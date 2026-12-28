# Design

## Context

add-seat-dispatch 已把 seat-agent 部署模板做到「hostPath 身份卷 + agy 镜像内置」；身份授权态是 agy 运行期会改写的目录树（令牌续期、缓存），不是静态凭据文件。九江集群节点不出网，所有镜像经构建机推 Harbor。

备份源侦察实况（2026-12-28，kubectl 只读）：infra 命名空间有 helm 安装的 4 副本分布式 MinIO（`minio-0..3`，Service `minio.infra.svc.cluster.local:9000` 与 `minio-console:9001`）；new-pms、moldex-maas-new、pisces-data 等应用按「每应用独立凭据 Secret」接入（如 `MINIO_ENDPOINT=minio.infra.svc.cluster.local:9000` + `pms-minio` Secret 的 ACCESS/SECRET KEY）。jupiter 命名空间只有 `default-deny-ingress`、无 egress 默认拒绝；infra 无任何 netpol——跨命名空间访问 9000 现网即通。

开源 MinIO 2026-04-25 归档、镜像与二进制全线下架（GitHub archive、dl.min.io 410、Docker Hub 仓库移除），自建新实例不可行；用户拍板复用现存实例。本 change 的动机与范围见 proposal.md。

## Goals / Non-Goals

**Goals:**
- 授权态成为集群级资源：Pod 漂移到任意池节点、节点损坏重建，都不丢授权态、不需重新初灌。
- seat-agent 服务代码零改动，改动全部落在部署物（卷形态 + initContainer + sidecar）。
- 备份恢复式最小闭环：起动拉取、周期回写、preStop 回写、初灌推入、回滚路径。

**Non-Goals:**
- 传输 TLS 与网络层隔离：复用集群现状（无 egress deny、无 infra netpol），靠独立凭据与桶内前缀隔离，边界如实标注。
- 跨身份分布式写锁、事件驱动（fs-watch）回写、bucket 版本化：登记遗留。
- MinIO 实例自身的升级与运维：归 infra 现有归属，本 change 只做消费方。
- DaemonSet 化与多池节点扩容、seat-ledger 接线：不变。

## Decisions

### D1 备份恢复式而非 FUSE 挂载

备选 s3fs/mountpoint-s3 直接把 bucket 挂成本地文件系统被否决：POSIX 语义不完整（原子 rename、文件锁），agy CLI 的写行为不可控，故障面大。选定 initContainer 拉取 + sidecar 周期回写：agy 看到的仍是普通本地目录，行为零变化；代价是回写损失窗口（见 D4）。

### D2 同步客户端用 rclone，state-sync 自建小镜像

备选 MinIO 官方 mc 被否决：开源 MinIO 归档后 mc 二进制全线下架（dl.min.io 410），不可获取。选定 rclone：活跃维护、单二进制、alpine 仓库有包；且 `rclone copy` 天然「只新增/更新、不删除」，与回写不传播删除的语义完全一致（mc mirror 需靠不带 --remove 达成，rclone 无此误操作面）。拉取同样用 `rclone copy`（远端空时不动本地，避免异常情况清空工作集）。state-sync 镜像 = 固定版本 alpine + rclone + 内嵌拉取/回写脚本，经 buildx-push.sh 推 Harbor；alpine 版本钉住镜像 tag，rclone 版本以构建日志与 README 记录。

### D3 接入参数与对象布局

端点 `minio.infra.svc.cluster.local:9000`（对齐参考应用 new-pms 的 `MINIO_ENDPOINT` 写法）；传输模式对齐参考应用的 secure 标志，现场核对取值。凭据为 jupiter 专用 AccessKey/SecretKey（现场经 minio-console 申请，Secret 占位注入，root 凭据不落 jupiter）。bucket 固定名 `jupiter-identities`（现场创建），身份前缀 `<identityId>/` 与本地 `AGENT_IDENTITY_ROOT/<identityId>/` 一一对应，拉取/回写都是整目录 `rclone copy`。rclone 经环境变量配置 remote（`RCLONE_CONFIG_S3_TYPE=s3`、endpoint、force-path-style、凭据），无配置文件落盘。

### D4 回写时机与损失窗口

sidecar 每 60 秒（env 可调）整目录回写一次，preStop 再补一次；`rclone copy` 不删除远端对象，本地删除永不传播（防瞬时空目录清空备份源）。损失窗口 = 回写间隔 + 在途写入；崩溃落在窗口内时最近变更丢失，其中 refresh_token 轮换撞上窗口会让该身份授权态失效需重新初灌——按 GE 令牌约 1 小时量级的续期节奏，60 秒窗口撞上的概率低，风险如实标注不掩盖（spec「供给边界如实标注」）。

### D5 单属主保证

同一身份同时只允许一个 Pod 运行：当前部署形态是每池节点一条 Deployment + Recreate（同节点不留双写）；跨节点漂移只发生在原 Pod 消失后（节点故障/缩容），派发侧身份租约（Redis CAS）兜底运行期互斥。v1 不引入对象存储写锁，靠「部署形态 + 租约」组合，边界写进文档。

### D6 部署顺序与回滚

接入核对（端点连通、bucket 与独立凭据就绪）先于 seat-agent 上线；seat-agent 身份卷切 emptyDir 后，原 hostPath 模板保留在 git 历史作回滚路径。初灌在接入核对后、身份注册（add-seat-dispatch 4.5）前完成。存储实例本身零部署动作。

### D7 复用共享 MinIO 而非自建（apply 期修订，2026-12-28 用户拍板）

原设计自建 in-cluster MinIO。apply 期发现开源 MinIO 已归档且分发全断（见 Context），用户拍板复用九江现存共享实例并参考其他应用接线。代价与边界：实例升级、备份、容量不受 jupiter 控制；跨命名空间可达、无网络层隔离（现网所有消费方同姿态）；v1 靠独立 AccessKey + 专用桶 + 桶内身份前缀隔离，网络隔离与版本化登记遗留。

## Risks / Trade-offs

- [回写损失窗口内 Pod 崩溃，令牌轮换撞窗口则授权态失效] → 60s 间隔 + preStop 兜底；README 提供重新初灌步骤；事件驱动回写登记遗留。
- [共享 MinIO：jupiter 侧无实例控制权，误删桶/凭据回收属外部风险] → 专用桶 + 独立 AccessKey 最小授权；接入参数与恢复步骤在 README 可查；实例运维归 infra。
- [v1 集群内明文传输授权态、无网络层隔离] → 与现网消费方同姿态；独立凭据限损；TLS 与网络策略登记后续加固。
- [rclone 整目录扫描在授权态文件多时开销增大] → 单试点身份量小（个位数目录树），开销可忽略；身份规模上来后再议增量同步。
- [与 add-seat-dispatch 同占 deploy/k8s/seat-agent.yaml] → 串行合并：本 change 先合并，add-seat-dispatch 4.2-4.5 执行时按新模板走；其 tasks 4.2 主机前置表述届时同步修订。

## Migration Plan

按 D6 顺序：推 state-sync 镜像 → 接入核对（连通性、bucket、独立凭据）→ 初灌授权态 → apply 新 seat-agent 模板 → 身份注册与冒烟（并入 add-seat-dispatch 4.3-5.5 现场执行）。回滚：seat-agent 卷换回 hostPath 模板（节点绑定模式，授权态回节点本地），不涉及存储实例变更，不影响通道一 adapter 链路。

## Open Questions

- `MINIO_SECURE` 取值（参考应用有此标志，现值未侦察到）：现场核对 rclone endpoint 用 http 还是 https，不阻塞方案。
- bucket 创建与 jupiter 独立 AccessKey 申请：现场经 minio-console 完成（README 步骤化），属执行期动作而非方案分歧。
