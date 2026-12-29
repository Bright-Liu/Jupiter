# Tasks

> 合并纪律：本 change 与 add-seat-dispatch 同占 `deploy/k8s/seat-agent.yaml` 与 README，MUST 串行合并。本 change 建议先合并，add-seat-dispatch 4.2-4.5 按新模板执行（其 tasks 4.2 主机前置表述届时同步修订）。本地验证以模板语法、镜像构建与 rclone 行为模拟为界；真机漂移与故障恢复移九江首跑。备份源复用九江现存共享 MinIO（infra 命名空间），本 change 零存储实例部署动作（2026-12-28 用户拍板，见 design D7）。

## 1. 授权态同步镜像

- [x] 1.1 新增 `deploy/docker/state-sync.Dockerfile`（固定版本 alpine + rclone）与拉取/回写脚本：`pull`（先重试等待备份源就绪，再 `rclone copy <remote> <local>`，远端空为无操作）、`push`（循环 `rclone copy <local> <remote>`，天然不传播删除，失败只记日志不退出）、`push-final`（preStop 用一次性回写）。预期本地构建成功且三个子命令在模拟目录树上行为正确（空桶无操作、删除不传播、失败不致命）。
- [x] 1.2 `deploy/scripts/buildx-push.sh` 清单增 `state-sync`，构建 linux/amd64 推 Harbor。预期 Harbor tags/list 可见镜像。

## 2. 部署模板

- [x] 2.1 `deploy/k8s/seat-agent.yaml` 接入备份源：新增 jupiter 侧 Secret（`minio-access-key`/`minio-secret-key` 占位，注明现场申请方式）；身份卷 hostPath → emptyDir；新增 initContainer（state-sync 镜像 `pull`）与 sidecar（state-sync 镜像 `push` 循环 + preStop `push-final`），端点 `minio.infra.svc.cluster.local:9000` 与 secure 标志走 ConfigMap/env 占位。预期模板中不再出现身份 hostPath，init fail-fast 语义与 sidecar 资源初值（保守值）在注释可查，安全基线（只读根文件系统、drop ALL）与既有容器一致。

## 3. 文档与占位符

- [x] 3.1 `deploy/k8s/README.md` 增「授权态存储（共享 MinIO 备份恢复式）」章节：备份源接入参数（端点、bucket、独立凭据申请）、初灌步骤（port-forward + rclone 推 bucket，凭据用户提供不经手）、漂移与故障恢复语义、五项边界（损失窗口/令牌轮换/共享实例无网络隔离/明文传输/单属主）、hostPath 回滚切换方法、state-sync 与 rclone 版本记录。预期占位符清单增补 `<MINIO_ACCESS_KEY>`/`<MINIO_SECRET_KEY>` 等新项，空走无缺漏。
- [x] 3.2 修订 add-seat-dispatch tasks 4.2 与 README 主机前置表述：`/data/identities` hostPath 前置作废，初灌改走共享 MinIO。预期两 change 文档表述一致，无互相矛盾步骤。

## 4. 本地验证与合并

- [x] 4.1 本地 docker 起临时 S3 兼容存储，跑通 pull/push/push-final 三脚本闭环：推入模拟授权态 → 空 local 拉取一致 → 本地删文件回写不删除远端 → 停备份源 push 不退出。预期四断言全部成立。
- [x] 4.2 `openspec validate add-identity-state-store --strict` 通过；`scripts/verify-all.sh` 全绿（服务代码零改动，作为回归确认——2026-12-29 巡检#36 补勾：strict 当日复核 valid；verify-all 于 2422a15/2422a15 后门跑 EXIT=0 已含本 change 全部改动；15bc66f 在 master 历史可溯认）。
- [x] 4.3 按 worktree 流程串行合并回 master 并推送；镜像推送后查 Harbor tags/list。（2026-12-29 巡检#36 补勾：15bc66f 合并入 master、origin 已对齐（c4fa7b4..0ca7f57 三次推送）；state-sync:15bc66f 推 Harbor 且 tags/list 核验记录即 15bc66f 提交信息）

## 5. 九江真机上线（外部依赖：现场）

- [x] 5.1 BLOCKED-ON-add-seat-dispatch 4.2-4.5：seat-agent 以新模板上线、用户完成初灌、身份注册。预期 Pod ready、初灌后身份授权态经拉取可用。备份源接入已完成，见子项 5.1.1。（2026-12-29 勾选：seat-agent 双副本上线（bd7f573/1ef74b9/4515e03 后全绿）；初灌形态=Pod 内签发+sidecar 自动推桶（无 Mac 中转）；身份 agy-seat-01 注册并 start ready；授权态经拉取可用=Pod 重建后 start 成功并用其完成真实回合）
  - [x] 5.1.1 备份源接入（2026-12-28 完成；用户确认照既有应用先例由 Agent 经集群代建）：bucket `jupiter-identities` 由用户在 minio-console 创建；MinIO 用户 `jupiter-sync` 与桶级策略 `jupiter-identities-rw`（仅该桶可见可读写；范围证据=受限账号列桶仅见此桶）经 minio-0 内置 mc 创建，密钥明文未打印、未落仓库；`MINIO_SECURE=false` 定案（对齐 new-pms 接线），端点 `http://minio.infra.svc.cluster.local:9000`；Secret `minio-credentials@jupiter` 已注入真值（sk 尾 4 位 dd35 供用户核对）；端到端验证 Pod（state-sync:15bc66f）四断言通过：jupiter→infra 跨命名空间空桶拉取、推探针桶内可见、删本地文件后 pull 恢复、清理探针后桶恢复空。验证 Pod 已删。
- [x] 5.2 漂移与恢复真机抽验：删 Pod 重建拉取恢复；条件允许时演练节点故障场景。预期授权态完整、身份无需重新初灌。验证结论回填本 change 并更新 README 验证状态节（未实测项不得冒充已验证）。（2026-12-29 勾选：镜像滚动三轮共 4 次 Pod 重建，每次 seed-identities 从桶整目录恢复（GE token restored 实证）+start 成功；节点故障演练未做（双副本分落两 worker，单节点故障=另一副本不承载该身份——单属主边界，真实演练记为后续事项））

## Workflow follow-up

- 归档走 openspec-archive-change，规格合入 `openspec/specs/identity-state-store/`。
- 遗留登记：TLS 与网络层隔离、bucket 版本化、事件驱动回写、DaemonSet 化多节点扩容。
