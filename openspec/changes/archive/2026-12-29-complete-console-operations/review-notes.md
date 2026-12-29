# 评审记录（2026-12-28）

- 评审方式：受用户委托代评，5 个只读代理并行覆盖 15 个 change（本 change 属 seat-router 域组）。证据抽检结论：`capacity-routes.ts:591-687` 实数七个容量端点，proposal 原文「六个读/写端点」确为笔误；`live.ts` 未就绪文案过时、五页整页 mock 等现状锚点与源码相符。

## 结论

⚠️ 通过但需修。P1×1 已修复：

- P1-1 design 风险表「本地容器 preview 必测」与 tasks 3.5 的本地预期不可执行：vite preview 不下发 CSP，容器内浏览器验证依赖现场环境。修法落点：design.md 第 6 节风险表 CSP 行与 tasks.md 3.5 已把本地范围收窄为「nginx/ConfigMap 文本核对 + `dist/index.html` 内联脚本 grep + 构建通过（不跑容器）」；容器内浏览器 CSP 验证并入 tasks 4.6 的 DEFERRED 项，4.6 措辞同步注明 vite preview 不下发 CSP、须在 nginx 容器内验证。

P2×3（均已修）：

- P2-1 proposal.md「接 capacity 六个读/写端点」与 tasks 1.1 的七端点清单不一致：已改「接 capacity 七个端点」。
- P2-2 总览页数据源清单在 specs/admin-console/spec.md 保留 `GET /admin/v1/identities`，tasks 2.1.1 缺用途说明：已补「储备计数取 `GET /admin/v1/identities`（身份总数与状态分布用于总览储备计数）」，与 spec 数据源清单对齐。
- P2-3 「取消排空按钮恒禁用」缺合并后接线条件：tasks 2.4.6 与 1.6 已补「若 complete-capacity-runtime 的 cancel 端点已合并则接线启用，未合并前维持禁用」。design 4.4 与 5.4 矩阵原文「取消端点缺失期间恒 disabled」语义已含该条件，记录保留不改。

## 实施放行说明

- 闸门已撤：proposal.md 与 tasks.md 头部的立项评审闸门引用块已替换为放行说明。
- 真机/浏览器联调（tasks 4.6，含容器内浏览器 CSP 验证）、九江现场项与真实凭据项仍是硬门，未完成项不勾选，不得声称真机验收；真实外部调用一律 mock。
- 合并顺序（本 change 的位置）：本 change 预期独占 `web/console/` 与 `deploy/docker/web-console*`，无同文件并行 change，按全局 worktree 纪律独立实施。
- 跨 change 依赖：若 complete-ledger-pipeline 重新生成 contracts 前端类型，rebase 后以重新生成产物为准，投影测试随之对齐；complete-capacity-runtime 的 cancel 端点合并后可接线启用取消排空，未合并不阻塞本 change 其余任务。

## 遗留

- 无。P2 三项均已修；design 4.4/5.4 取消按钮措辞按原文语义保留（已在 P2-3 说明）。
