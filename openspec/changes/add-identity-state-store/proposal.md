# Proposal

## Why

身份授权态目前以 hostPath（`/data/identities`）留在池节点本地：Pod 与节点绑死，节点故障后授权态丢失需重新灌入，多节点扩容与 DaemonSet 化被存储形态卡住。用户拍板（2026-12-28）按「备份恢复式」引入对象存储作为授权态的集群级备份源：运行时仍用本地工作集，Pod 起动时拉取、运行期周期回写，Pod 因此能在任意池节点漂移，节点损坏不再丢授权态。

备份源复用九江集群现存共享 MinIO（infra 命名空间，helm 安装 4 副本分布式，Service `minio.infra.svc.cluster.local:9000`；new-pms、moldex-maas-new、pisces-data 等应用已按「每应用独立凭据 Secret」模式接入）。开源 MinIO 已于 2026-04-25 归档且镜像/二进制全线下架，自建新实例不可行；用户拍板（2026-12-28）直接复用现存实例并参考其他应用接线。

## What Changes

- 授权态备份源接入九江现存共享 MinIO：jupiter 侧新增凭据 Secret 模板（占位，独立 AccessKey 由现场经 minio-console 申请）、专用 bucket 与按身份前缀隔离的布局约定；不部署新的存储实例。
- 新增授权态同步镜像 state-sync（alpine + rclone，固定版本）：initContainer 在 Pod 起动时从 MinIO 拉取授权态到本地工作集（备份源不可达 fail-fast，Pod 不起动）；sidecar 按固定间隔（默认 60s）与 preStop 把本地工作集回写 MinIO；回写不传播删除（`rclone copy` 语义）。镜像由构建机以 linux/amd64 推 Harbor，集群零外网拉取。
- seat-agent 部署模板身份卷从 hostPath 改为「initContainer 灌入 + sidecar 回写」的 emptyDir；`AGENT_IDENTITY_ROOT` 挂载点不变，seat-agent 服务代码零改动。
- 授权态初灌流程改为：用户在本地经 port-forward 用 rclone 把授权态推入专用 bucket；凭据明文不经手、不入库。
- 回滚路径：身份卷换回 hostPath 模板即回到节点绑定模式，README 记录两种模式切换方法。
- 不在本 change 内：传输 TLS 与网络层隔离（v1 复用集群现状：jupiter 无 egress 默认拒绝、infra 无 netpol，靠独立凭据与桶内前缀隔离，如实标注）、跨身份分布式写锁、事件驱动（fs-watch）回写、bucket 版本化（登记遗留）、MinIO 实例自身的升级运维（归 infra 现有归属）、DaemonSet 化、seat-ledger 接线。

## Capabilities

### New Capabilities

- `identity-state-store`: 身份授权态的集群级存储与漂移供给——集群现存对象存储作备份源、Pod 起动拉取、周期与 preStop 回写、初灌与恢复语义、损失窗口与单属主边界、凭据注入与隔离边界。

### Modified Capabilities

（无。）k8s-deployment 的「部署顺序与字段替换文档」requirement 正被在途 change add-seat-dispatch 修改（未归档），本 change 不叠加修改同一 requirement；本 change 带来的 README 增补作为实现任务落在 tasks.md，行为性要求全部收敛在新 capability 内，避免在途 delta 冲突。

## Impact

- `deploy/k8s/`：seat-agent.yaml 身份卷重构（hostPath → emptyDir + initContainer + sidecar）与 MinIO 凭据 Secret 占位；README 增备份源接入、初灌、恢复与回滚章节及对应占位符。不新增存储实例部署物。
- `deploy/docker/`：新增 state-sync 镜像 Dockerfile（alpine + rclone，固定版本）。
- `deploy/scripts/buildx-push.sh`：构建清单增 state-sync。
- 服务代码零改动：seat-router、seat-agent、agy-shell、seat-ledger、web-console、assistant-adapter 均不动。
- 外部依赖：现场为 jupiter 申请独立 MinIO AccessKey（经 minio-console，凭据不经手）、确认 bucket 名与 `MINIO_SECURE` 取值（对齐参考应用 new-pms 的接线）。
- 与 add-seat-dispatch 的接续：建议本 change 在其 4.2-4.5（seat-agent 首次 apply）之前合并上线，seat-agent 一次上线即备份恢复版，避免 hostPath 上线后再迁移；其 tasks 4.2 的「主机前置 /data/identities」表述届时同步修订。
- 验证边界：本机可验证模板语法、镜像构建与 rclone 拉取/回写行为模拟；真机漂移与节点故障恢复属九江首跑验证项，交付时按惯例标注「未经端到端实测」。
