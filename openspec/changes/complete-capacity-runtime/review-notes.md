# 评审记录（2026-12-28）

- 评审方式：受用户委托代评，5 个只读代理并行覆盖 15 个 change（本 change 属 seat-router 域组）。证据抽检结论：`capacity-routes.ts:591-687` 确注册七个容量端点、迁移目录最大编号确为 `20261224000002`，drain-service 与 drain-gate 零生产引用等 Why 锚点与源码相符。

## 结论

⚠️ 通过但需修。P1×2 已全部修复：

- P1-1 proposal「合并顺序」条目与 design D9 只写了 add-seat-dispatch 串行，缺与 harden-dispatch-state-machine 的互相串行约定。修法落点：proposal.md 合并顺序条目与 design.md D9（新增第 5 条）补镜像条款：harden 先合、本 change rebase 后合，`shared/contracts` 契约注册表（`METRIC_CATALOG` 等）同名条目以先合者为准。
- P1-2 tasks 2.3 写「错误体可带 `active_drain_id`」，弱于 specs/capacity-runtime/spec.md「错误响应 SHALL 携带 `active_drain_id`」。修法落点：tasks.md 2.3 改为「错误体必带 `active_drain_id`」；spec Requirement 保持不动。

P2×2（均已修）：

- P2-1 pnpm 命令统一为 npm（仓内 canonical 是 npm workspaces）：tasks.md 全篇 6 处（`pnpm test`→`npm test`、`pnpm gen:artifacts`→`npm run gen:artifacts`、`pnpm typecheck`→`npm run typecheck`）；design.md D7、D9 第 3 步与 Test Plan 共 3 处同步对齐。
- P2-2 tasks 4.0 加注：实施期间独占 `openspec/changes/add-capacity-control/` 目录，串行纪律照 proposal 合并顺序条目。

撤闸门时一并做的一致性修正（闸门已撤，原文残留的待批表述改为已过评）：

- proposal.md Impact 末行「闸门」条目的草案待批表述改为「立项评审已通过，实施放行；BLOCKED-ON 与真实凭据项仍是硬门」。
- tasks.md 执行约定括注「用户批准 apply 后生效」改为「立项评审通过后生效」。
- design.md 头部同款闸门引用块替换为放行说明；D9 第 4 条原「闸门未解除前不得执行其中任何写操作」的措辞改为「绝不 git push」。

## 实施放行说明

- 闸门已撤：proposal.md 与 tasks.md 头部引用块已替换为放行说明（design.md 头部同款引用块一并替换，避免 grep 残留）。
- 任务内 BLOCKED-ON-USER（如 task 4.0 修订 add-capacity-control 未归档工件仍需用户批准）/BLOCKED-ON-现场（九江真机迁移、集成与 E4/E7/E8 相关的上限校准与预测序列）与真实凭据项仍是硬门，不得绕过；真实外部调用一律 mock。
- 合并顺序（本 change 的位置）：add-seat-dispatch 先合并 → harden-dispatch-state-machine 先合并 → 本 change 在两者合入 master 后 rebase 再合；同文件（`server.ts` 装配段、`dispatch-service.ts`、`observability/metrics.ts`、`shared/contracts` 契约正本）串行改，后合并者负责冲突消解，解完重跑 tasks 5.1 与 5.5 验证。

## 遗留

- 无。P2 两项均已修，无保留项。
