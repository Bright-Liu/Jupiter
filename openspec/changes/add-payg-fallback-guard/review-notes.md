# 评审记录（2026-12-28）

- 评审方式：受用户委托代评（平台门控域组）；默认安全姿态与用户门完备性核实通过（无可被自动化误执行的真实付费/凭据路径）。
- 结论：⚠️ 通过但需修 → P1/P2 逐条（已修落点/记录保留）。
- 实施放行：闸门已撤；BLOCKED-ON-USER（GCP 预算与 key/烧钱确认）与真机项仍是硬门；不 push；真实外部调用 mock。

## 事实基线核实（评审前置）

- master f5d7022 已把 `model_dispatch_unavailable`/`model_dispatch_upstream_error`/`model_dispatch_timeout` 登记进 `shared/contracts`（`data/error-codes.json` 与 `src/error-codes.ts` 各增 24 行）。
- `shared/contracts/test/error-codes.test.ts` 评审当日实跑 `pnpm vitest run test/error-codes.test.ts`：7 passed (7)，全绿。
- add-observability-stack 已有完整四工件（proposal/design/tasks/spec，tasks 42 项全部未勾选）；其 tasks 3.15 已登记 PAYG 开关告警规则 `JupiterPaygFallbackEnabled`，标注 blocked-by 本 change。

## P1（阻断级，已修）

- P1-1 过期前提「`error-codes.test.ts` 当前失败 2 项」：三码已在册且测试全绿，原「两种情形对齐」分支失效。已改落点：proposal.md Impact「测试现状」条、design.md 7.1 第三点、tasks.md 1.2（缩减为核对性条目：核对三码已在册且测试绿，本 change 仅新增 `payg_budget_exceeded` 走三处锁步）。
- P1-2 `payg_settings.active_policy_id` 与 spec.md「caller MUST 显式绑定、MUST NOT 存在通配授权」存在矛盾空间：已在 design 4.3 定死「一期仅登记、不参与授权判定，4.1 判定链只认 caller 的 `fallback_policy_id`」，并注明二期再评估全局缺省策略。

## P2（建议级，已修）

- P2-3 kill switch 拒绝码二选一悬置：tasks 4.3 固定为复用 503 `model_dispatch_unavailable`（语义=派发不可用），不新增错误码；`payg_budget_exceeded` 仅用于预算维度。
- P2-4 代理变量前置核对：tasks 5.5 补「核对 seat-router 运行镜像 Node ≥22.21（`NODE_USE_ENV_PROXY` 行为依赖 minor 版本），不符先升基镜像再加代理变量」。
- P2-5 add-observability-stack 过期表述（「空脚手架」「目录当前仅 `.openspec.yaml`」）：proposal.md Why 第 4 点与 Impact 并行边界条、design.md 1.2 告警条已按实况改写（已立项完整四工件；开关规则在其 tasks 3.15 登记 blocked，预算与 kill 告警需求待本 change 交付 PromQL 后并入）。

## 保留的硬门（未解除）

- tasks 第 1 组配置与第 6 组真机全部 BLOCKED-ON-USER：GCP 项目与 API 开通、key/SA 真值写 Secret、预算设定、书面单次烧钱确认，均由用户本人执行。
- 默认安全姿态复核通过：`PAYG_FALLBACK_ENABLED` 三层缺省 false、无授权不触网、Redis 故障 fail closed；fake provider 默认零调用测试（tasks 6.1）是一票否决项。
- 实施会话不 push；真实外部调用一律 mock。
