# 评审记录（2026-12-28）

- 评审方式：受用户委托代评，5 个只读代理并行覆盖 15 个 change（本 change 属 seat-router 域组）。证据抽检结论：`services/seat-router/migrations/` 当前最大编号确为 `20261224000002_capacity_runtime.js`，design 引用的 candidate-selector 规则 6、config.ts 跨字段校验缺口等锚点与源码相符。

## 结论

⚠️ 通过但需修。P1×3 已全部修复：

- P1-1 合并纪律缺与 complete-capacity-runtime 的串行约定。修法落点：proposal.md「Dependencies / 合并纪律」新增一条，写明互相串行、本 change 先合并、capacity-runtime rebase 后合，`shared/contracts` 的 `METRIC_CATALOG` 等契约注册表同名条目以先合者为准。
- P1-2 tasks 2.1 事件清理批次上限写「1-1000」，与 design D6/D8 的「整数 1-10000」不一致。修法落点：tasks.md 2.1 改为「批次 1-10000」。
- P1-3 tasks 9.1 迁移验证写「九江或本机 docker」，与「本机不起 docker」纪律冲突。修法落点：tasks.md 9.1 删「或本机 docker」，统一标 BLOCKED-ON-现场（九江）。

P2×1：

- P2-1 pnpm/npm 命令统一核查：已核查，本 change 四工件全部使用 npm（`npm test`、`npm run gen:artifacts`、`npm run test:integration` 等），无 pnpm 残留，无需修改。

## 实施放行说明

- 闸门已撤：proposal.md 与 tasks.md 头部的立项评审闸门引用块已替换为放行说明。
- 任务内 BLOCKED-ON-USER/BLOCKED-ON-现场/E4/E7/E8 与烧额度、真实凭据项仍是硬门，不得绕过；真实外部调用一律 mock。
- 合并顺序（本 change 的位置）：add-seat-dispatch 先合并 → 本 change rebase 建 worktree 实施 → complete-capacity-runtime 在本 change 合并后 rebase 再合。
- 同文件串行纪律：`server.ts`、`dispatch-service.ts`、`chat-dispatch.ts`、`src/scheduling/` 目录与 `shared/contracts` 契约正本均与其他活跃 change 串行改，后合并者负责 rebase 与冲突消解，迁移编号撞号按 tasks 9.1 续编。

## 遗留

- 无。P2 无保留项。
