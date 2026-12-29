# Proposal: add-payg-fallback-guard（官方 API 付费兜底守卫：显式开关、分组授权与预算硬闸）

> ✅ **立项评审通过（2026-12-28，受用户委托代评）**：四工件经独立评审并完成 P1 修订（结论见本目录 review-notes.md）。实施放行：巡检自动化/子代理可创建 worktree 实施本 change，但必须遵守——任务内 BLOCKED-ON-USER/BLOCKED-ON-现场/烧额度与真实凭据项仍是硬门不得绕过（ge-refresh 第 0 组路线裁决、payg 第 6 组真实付费门、multinode 现场验收均未解除）；真实外部调用一律 mock；同文件串行合并纪律照 proposal 执行；绝不 git push。

## Why

验收 #26 是计费高敏感红线。Virgo《seat_entitlement_newapi_three_family_design》第 11.2 节验收清单第 26 条（约 988 行）明确要求：「席位池耗尽、429、403 和超时均不会静默切换到 Agent Platform PAYG；任何付费兜底必须显式分组、显式开关并触发预算告警。」同文 8.3 节指出，New API 通道层「任一通道熔断时不做自动回退，直接拒绝并告警」，把流量切到族一 A 按量付费通道等于隐式启用 PAYG；12.2 风险登记把「席位耗尽后静默产生 PAYG 账单」列为中风险，缓解措施是双通道分组隔离、禁用隐式故障转移、PAYG 开关与预算告警独立。

当前 Jupiter 代码没有任何官方 API 兜底实现：

- 通道一为 assistant-adapter 的 GE streamAssist 坐席 Assistant 日池（按次 query_count 计量），通道二为 seat-router 经 seat-agent 到 agy 坐席 Developer tools 周池（token 计量）。
- 通道二在池耗尽时由 `services/seat-router/src/routes/chat-dispatch.ts` 把 `SchedulingUnavailableError` 映射为 503 `model_dispatch_unavailable`；上游 429/403 经 DispatchService 故障处置后映射为 502 `model_dispatch_upstream_error`，超时映射为 504 `model_dispatch_timeout`。全部是拒绝，不存在付费切换。
- 仓库内没有 `generativelanguage.googleapis.com` 或 `aiplatform.googleapis.com` 的 provider 适配器，没有 PAYG 开关、预算计数或预算告警。
- `web/console/src/pages/alerts/data.ts:31` 的告警原型已列「PAYG 开关：超额按量付费被打开」规则，同文件还有「quotatype 出现按量」规则；`complete-capacity-runtime/proposal.md:31` 把含 PAYG 类在内的 14 条告警规则划归 `add-observability-stack`（该 change 已立项完整四工件，PAYG 开关告警规则已在其 tasks 登记为 blocked 待本 change 指标）。本 change 需要产出指标与规则需求与之对接。
- 契约侧 `shared/contracts/src/ledger-event.ts` 的台账联合只有 `channel1`/`channel2` 两个判别值，没有 `family`/`fallback` 字段；`shared/contracts/src/error-codes.ts` 没有预算拒绝码；`shared/contracts/src/metrics.ts` 没有 PAYG 指标。任何新增标签与错误码 MUST 先走契约正本、生成工件与黄金向量。

本 change 的目标是在不改变「默认拒绝、绝不静默付费」现状的前提下，提供一套默认关闭、逐 caller 显式授权、独立分组预算、跨副本计数、可即时 kill switch、全链路审计与对账的官方 Gemini API 兜底能力，作为两池之外受控的族一 A 通道。

## What Changes

- 契约先行（apply 第 1 组任务）：在 `shared/contracts` 登记新稳定错误码 `payg_budget_exceeded`（503，非 draft，同步 `services/seat-router/src/errors.ts` 的 AppErrorCode 联合、STATUS_BY_CODE 与一致性测试）；登记 `jupiter_payg_fallback_total`、`jupiter_payg_fallback_duration_ms`、`jupiter_payg_budget_usage_ratio`、`jupiter_payg_budget_tokens_used`、`jupiter_payg_enabled`、`jupiter_payg_kill_switch` 等指标；扩展台账 schema 增加官方 API 事件变体（`channel3` 与/或 `family=official-api`、`fallback=true`，usageMetadata 五字段映射的 token 组），新增 family 枚举与黄金向量；扩展 `shared/contracts/openapi/admin-api.yaml` 覆盖 PAYG 管理端点；重新生成 `data/error-codes.json`、`data/metrics.json` 与 JSON Schema 工件。
- seat-router 新增 `src/payg/` 模块：配置默认值 `PAYG_FALLBACK_ENABLED=false`；官方 provider 端口与一期 Gemini Developer API 适配器（`generativelanguage.googleapis.com/v1beta` 的 `generateContent`/`streamGenerateContent?alt=sse`，`x-goog-api-key` 头鉴权，OpenAI chat 形态与 Gemini canonical 请求/响应/SSE 双向翻译）；Vertex AI 适配器（`{location}-aiplatform.googleapis.com` generateContent，服务账号 JSON 换 OAuth token 或 ADC）作为同端口可选实现，是否同期实施由用户门决定。
- 显式授权与分组：caller 配置新增 `fallbackEnabled`、`allowedFallbackFamilies`（当前唯一合法值 `official-api`）、`fallbackPolicyId` 三字段，贯穿校验、仓库列、管理 API、OpenAPI 与审计；新增 `payg_fallback_policies` 表（allowed_models、trigger_classes、日/月 token 与请求上限、阈值百分比、provider 选择）与 `payg_settings` 单行运行时配置（全局开关、kill switch、版本）。
- 兜底状态机：在 chat-dispatch 原坐席尝试终态失败（池不可用、上游 429/403、超时）且响应头未写出时，按「全局开关 → caller 授权 → family/model 匹配 → policy 触发类别 → kill switch → Redis 原子预算预留」顺序判定，全部通过才发起恰好一次官方 API 调用；MUST NOT 在多个 key/project 间重试，provider 客户端禁用自动重试；流式响应头一旦写出 MUST NOT 切换上游。
- 预算闸门：一期 Redis Lua 原子预留-结算计数器（日/月窗口、token 与请求数双维度、跨副本准确），80% 阈值产生告警事件与指标，100% 调用前硬停并返回 `payg_budget_exceeded`；Redis 故障 fail closed。kill switch 经 Redis 即时键加 PG 持久行生效，目标传播延迟 ≤5 秒。二期 GCP Billing Budget Pub/Sub 推送对接只出设计与鉴权方案，不要求实施。
- 台账与审计：兜底调用经 `@jupiter/ledger-client`（新增 workspace 依赖）写独立 channel3/family 事件，`usageMetadata` 五字段如实入账并带 `fallback=true`，可用 correlation_id 把原池失败记录与付费兜底记录串联；管理写操作全部进既有 `admin_audit`（actor、前后值，密钥除外）。
- 安全与出口：新增独立 Secret 键 `GEMINI_API_KEY` 与/或 `VERTEX_SA_JSON`（占位入库，真值由用户操作）；把 assistant-adapter 已有的 `AIza`、`ya29.`、PEM 私钥脱敏模式与 `?key=` 查询参数脱敏补齐到 seat-router `observability/redact.ts` 并先补测试；出口复用现有 `HTTPS_PROXY` 海外 Squid 与 `NODE_USE_ENV_PROXY=1`，域名清单（`generativelanguage.googleapis.com`、`*-aiplatform.googleapis.com`、`oauth2.googleapis.com`）与并行 `harden-egress-network` 的 egress 矩阵合并。
- 部署与文档：`deploy/k8s/seat-router.yaml` 增量加 ConfigMap/Secret/env 占位与 README 替换清单；管理员 runbook（开通官方 API、设预算、配授权与开关、吊销 key、GCP 账单与台账对账）优先并入现有 `docs/auth-and-billing.md`。
- 测试：fake 官方 API（mock fetch + SSE 夹具）单测与 fastify inject 集成测试，覆盖默认零付费请求、显式授权才调用、预算硬停、kill switch、跨家族不静默重试、usage 入账、错误映射、密钥脱敏；真实 key 与真实计费调用标 BLOCKED-ON-USER，需用户提供 key、设定预算并书面确认单次烧钱测试。

## Non-goals

- 明确排除族三 T5 与任何私有协议复刻、加号池/直连执行器路线；本 change 只实现族一 A 官方公开 API（Gemini Developer API 与 Vertex AI 平台 API），不逆向任何 Antigravity/agy 私有端点。
- 不做员工侧账单、充值、月结、部门分摊与员工治理功能；`admin-console` spec 禁止员工治理，本 change 只做平台级预算、caller 归属与台账记录。
- 不做自动价格优化、多供应商竞价、多 key/project 轮询重试；一次失败即终态，付费调用不允许内部放大。
- 不做无开关的「智能兜底」、不做 New API 通道层隐式故障转移配置、不绕过 New API 的渠道管理；New API 仍是唯一对员工入口，兜底发生在 seat-router 内部且对 New API 呈现为同一上游响应。
- 不在本 change 实现 GCP Billing Budget Pub/Sub 接收端点（只在 design 给方案、鉴权与任务占位）；不实现 PrometheusRule/Alertmanager 规则文件本身，规则需求交付 `add-observability-stack` 合并。
- 不做控制台 PAYG 页面与两段式确认 UI：本 change 只交付管理 API 契约、`confirm_enable` 字段与对接说明；页面接线归 `complete-console-operations` 或经用户批准的后续 change，本 change 目录外文件一律不改。
- 不在本 change 为通道一 assistant-adapter 内置官方 provider；通道一保持自身 fail-closed，若未来需要通道一兜底，须让其流量经 seat-router 守卫或另立 change 复用契约。
- 立项评审通过（2026-12-28，见本目录 review-notes.md）放行的是契约与代码实施（真实外部调用一律 mock）；第 6 组真机与任何真实付费调用仍 BLOCKED-ON-USER，操作 GCP/集群/凭据一律由用户本人执行。

## Capabilities

### New Capabilities

- `payg-fallback-guard`: 官方 API 付费兜底的完整行为契约——默认零付费流量姿态，全局开关加 caller 显式分组授权，池失败后单次、可审计、带预算硬闸与 kill switch 的受控兜底，官方 usage 如实入账并以 family/fallback 标签与坐席池流量严格区分，密钥不泄漏，付费调用全程可观测、可对账、可审计。

## Impact

- 主要代码（apply 批准后）：新增 `services/seat-router/src/payg/`（config、provider 端口、gemini-dev/vertex 适配器、canonical 翻译与 SSE、policy/settings 仓库、budget-store Lua、fallback-orchestrator、admin payg-routes、payg-metrics）；修改 `services/seat-router/src/routes/chat-dispatch.ts`（失败分支接编排器，成功兜底经同一 sink 回程）、`server.ts`（装配与关停）、`config.ts`（PAYG_* 环境变量）、`errors.ts`（新错误码）、`observability/metrics.ts` 与 `observability/redact.ts`、`callers/validation.ts`+`caller-repository.ts`+`callers/service.ts`（三字段与审计快照）、`admin/routes.ts` 或新 `admin/payg-routes.ts`、`db/migrate.ts` 扫描的新迁移 `migrations/<时间戳>_payg_fallback.js`；`package.json` 增加 `@jupiter/ledger-client` workspace 依赖。
- 契约正本：`shared/contracts/src/error-codes.ts`、`src/metrics.ts`、`src/ledger-event.ts`、`src/index.ts`、`openapi/admin-api.yaml`、`data/*.json`、`schemas/*.json`、`fixtures/vectors/*` 与 `scripts/generate-artifacts.ts`（如需新 schema 工件）；`shared/ledger-client/src/events.ts` 的 channel 联合同步扩展。契约变更 MUST 跑 `npm run gen:artifacts` 与全部契约测试。
- 测试现状（2026-12-28 核实）：master f5d7022 已把 `model_dispatch_unavailable`/`model_dispatch_upstream_error`/`model_dispatch_timeout` 三个码登记进 `shared/contracts` 契约目录，`shared/contracts/test/error-codes.test.ts` 7 个用例全绿，不存在「实现与目录失配」前提。apply 本 change 时只需新增 `payg_budget_exceeded` 并走三处锁步（contracts 正本、seat-router `errors.ts`、生成工件）；draft 预留码（`daily_quota_exhausted` 等）保持不动。
- 部署：`deploy/k8s/seat-router.yaml` 增量（ConfigMap 的 `PAYG_FALLBACK_ENABLED` 默认 `"false"`、provider/project/location/阈值；Secret 的 `GEMINI_API_KEY`/`VERTEX_SA_JSON` 占位与 env 引用；如需出口代理则补 `HTTPS_PROXY`/`NO_PROXY`/`NODE_USE_ENV_PROXY`，与 assistant-adapter.yaml 同款）；`deploy/k8s/README.md` 替换清单与 `docs/auth-and-billing.md` runbook。
- 并行 change 边界：与 `complete-ledger-pipeline` 潜在冲突于 `shared/contracts/src/ledger-event.ts`、`shared/ledger-client` 与台账写入装配，MUST 串行合并并以重新生成产物为准；指标规则与 `add-observability-stack` 对接（该 change 已立项完整四工件，PAYG 开关告警规则 `JupiterPaygFallbackEnabled` 已在其 tasks 登记为 blocked-by 本 change，预算与 kill 告警需求待本 change 交付 PromQL 后按其 blocked 规则流程并入）；出口域名与 `harden-egress-network` 的 NetworkPolicy 矩阵合并；控制台 UI 与 `complete-console-operations` 协调。本 change 不修改上述 change 目录。
- 计费与用户门：默认配置永不产生付费流量。真实 GCP 项目开通 Gemini/Vertex API、创建 API key 或服务账号、设定预算金额与告警邮箱、把真值写入集群 Secret、以及任何真实付费冒烟调用，全部 BLOCKED-ON-USER，由用户本人决策与操作；tasks 第 6 组逐项列出门禁与书面确认要求。
