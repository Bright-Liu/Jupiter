# Proposal

> ✅ **立项评审通过（2026-12-28，受用户委托代评）**：四工件经独立评审并完成 P1 修订（结论见本目录 review-notes.md）。实施放行：巡检自动化/子代理可创建 worktree 实施本 change，但必须遵守——任务内 BLOCKED-ON-USER/BLOCKED-ON-现场/烧额度与真实凭据项仍是硬门不得绕过（ge-refresh 第 0 组路线裁决、payg 第 6 组真实付费门、multinode 现场验收均未解除）；真实外部调用一律 mock；同文件串行合并纪律照 proposal 执行；绝不 git push。

## Why

通道一（GE streamAssist 经 assistant-adapter 转 OpenAI 兼容接口）当前使用静态 `GE_BEARER_TOKEN`，access token 约 3600 秒过期。2026-12-27 起的现行续期是手动四步：本机 agy 刷钥匙串、`security` 命令取令牌、`render.mjs` 重写 `adapter.yaml`、`kubectl apply` 加 `rollout restart`。这套流程不可持续，事实如下。

- 过期即故障：令牌过期后对话请求对外返回 502 `internal_error`，adapter 日志 `error_class=upstream_status_401`，2026-12-27 已实际发生两次。
- 依赖单机与人：刷新依赖 macOS 钥匙串、本机 TUN 代理和 `/tmp/jupiter-ge-deploy/` 渲染套件；2026-12-28 `/tmp` 被整机清理，部署套件全部丢失，只能从集群 Secret 重建。
- Secret 变更不触发滚动：只 apply 不 restart 时 Pod 继续用旧令牌，续期操作有易漏的隐含步骤。
- ADR-007（Virgo `seat_pool_production_design.md`）已定案通道一使用持证用户身份池，并把凭据的刷新、吊销与员工离职回收列为通道一工作项；契约红线是数据库不存 OAuth 明文与 refresh token，只存卷引用。
- 代码侧已有接缝：`services/assistant-adapter/src/upstream/credentials.ts` 定义 `CredentialProvider` 端口与 `StaticTokenCredentialProvider`，注释明确后续替换为刷新实现；`src/redact.ts` 已有 `refresh_token` 赋值脱敏正则。仓库当前没有任何自动刷新实现，四个在途 change 均未覆盖该任务。

## What Changes

- 设立路线决策门（tasks 第 0 组，BLOCKED-ON-USER）：design.md 中立对照三条 OAuth 路线的合规、成本与风险。
  - 路线 A：用户自有 GCP 项目 OAuth 客户端加持证用户一次性授权。推荐。
  - 路线 B：gcloud 官方客户端 authorized_user 凭据流（ADC 三字段）。可行但官方客户端凭据用于服务端刷新的条款需核实。
  - 路线 C：借用 agy/Antigravity 二进制内 client_id 与 GOCSPX secret 加 agy refresh_token。Virgo 知识库 §3.5 归为 T5「令牌外用」禁止项一，本 change 明确不吸收、不实现提取与配对实测，除非用户书面承担合规风险并更新 Virgo 裁决。
- 新增路线中立的 OAuth 刷新运行时（落在 assistant-adapter）：从挂载 Secret 卷读取 client_id、client_secret、refresh_token；access token 剩余有效期低于阈值（缺省 300 秒）时主动刷新；进程内并发单飞；网络/5xx 指数退避；`invalid_grant` 进入独立失效态并告警；刷新成功后不重启即生效。
- refresh_token 轮换安全：Google 返回新 refresh_token 时经 Kubernetes API 乐观锁回写指定 Secret（最小 RBAC），写失败保留旧值、不丢态、重试并告警；多副本用进程内单飞加 Redis 短锁互斥，锁内不存令牌。
- 新增部署形态与迁移路径：独立 `assistant-adapter-ge-oauth` Secret、只读卷挂载、专用 ServiceAccount 与仅对该 Secret 的 get/update/patch 授权；新 provider 与静态 `GE_BEARER_TOKEN` 并存可回滚；手动四步续期保留为降级 runbook。
- 补齐吊销与员工离职生命周期：Google revoke 或管理台撤销、删除 Secret 并重启、停用 caller 与冻结调用方、凭据登记只存身份 ID 与卷引用；生命周期审计事件与指标名先在 `shared/contracts` 登记，不私造事件名。
- 明确外部依赖：告警规则对接 add-observability-stack（该 change 已立项完整四工件，`JupiterGeTokenRefreshFailing` 告警需求已在其 tasks 登记为 blocked-by 本 change，指标名与阈值以本 change 契约登记为准）；出海经现有 `HTTPS_PROXY` 访问 `oauth2.googleapis.com:443`，harden-egress-network 实施后迁入其 egress 代理与 NetworkPolicy；通道二 agy 身份授权态归 add-identity-state-store，边界不重叠。
- 验收以 mock OAuth 端点单测与 fastify inject 为主；真实 Google 刷新、作废演练标 BLOCKED-ON-USER，由用户选定路线并提供凭据后在批准的实施阶段执行，任何代理与会话不得自动提取凭据或实测。

## Non-goals

- 通道二 agy 身份授权态、身份目录树与 MinIO 存储：归 add-identity-state-store。
- 服务账号与 Workload Identity Federation（WIF）路线的验证与实现：E2 实测服务账号挂三角色仍被许可层拒绝；显式分证与 WIF 是 Virgo 附录 B.4 阶段二 P5 的后续候选，本 change 只在 design 登记。
- R10 法务评审、Google Cloud 条款 3.3(c)/API 条款 4b 适用性结论、GE 许可 2027-01-15 续期：属组织与用户行动，本 change 最终报告登记，不立实施任务。
- 任何真实凭据操作：不读取、不打印钥匙串，不提取 agy refresh_token 或二进制内 client_secret，不操作集群，直到用户书面批准路线（立项评审已通过，路线裁决仍 BLOCKED-ON-USER）。
- 多身份池化调度、按身份轮换出票与管理控制台页面：归 add-seat-pool-scheduling 等在途 change 与 add-admin-console；本 change v1 只服务当前单通道一身份。
- 新增集群内凭证管理服务或专用 UI：v1 用 Secret 加 runbook 加结构化审计日志；专用吊销端点与控制台页面后续另立。

## Capabilities

### New Capabilities

- `ge-credential-lifecycle`: 通道一 GE OAuth 凭据的全生命周期行为契约——路线合规门、到期前主动无感刷新、凭据卷挂载与存储/日志红线、刷新失败退避与安全降级告警、refresh_token 轮换不丢态、吊销即时生效与审计、部署迁移回滚与 egress/observability/identity-state-store 依赖边界。

### Modified Capabilities

（无。）行为要求全部收敛在新 capability `ge-credential-lifecycle`，不以 delta 修改已归档的 `assistant-adapter` 主 spec，避免与 add-anthropic-messages-api 等在途 assistant-adapter delta 叠加冲突。实施代码落在 `services/assistant-adapter`，合并串行纪律在 tasks.md 注明。

## Impact

- `services/assistant-adapter/src/`：新增 OAuth token provider、令牌状态机、Secret 回写端口与 Redis 刷新锁；扩展 `config.ts`、`redact.ts`、`index.ts`、`server/metrics.ts` 与测试。复用现有 `CredentialProvider` 接缝，上游客户端与协议层不改。
- `shared/contracts/src/`：登记新指标名与凭据生命周期审计事件 schema（禁存字段校验）。该包被多 change 共享，合并需串行并以 `openspec validate --strict` 双向确认。
- `deploy/k8s/assistant-adapter.yaml`：新增 OAuth Secret 模板、ServiceAccount、Role/RoleBinding、卷与挂载、刷新相关环境变量；`deploy/k8s/README.md` 新增 OAuth 授权灌入、迁移、回滚、吊销、离职清单与降级四步 runbook。
- 无 PostgreSQL 迁移、无 Redis 键结构持久化（仅短期刷新互斥锁，随机持有者值，不含令牌）。
- 网络：新增到 `oauth2.googleapis.com:443` 的出站访问，试点期复用 Secret 内 `HTTPS_PROXY`（海外 Squid，已验证可达该端点）；harden-egress-network 落地后切换。
- 验证边界：本 change 目录内只产出文档与规格；mock 端点单测、fastify inject 与模板静态校验在批准后的 apply 阶段执行。真机 Google 刷新、轮换与作废演练均为 BLOCKED-ON-USER。
