# 评审记录（2026-12-28）

- 评审方式：受用户委托代评（协议面域组）；错误码三处锁步机制、usage 黄金例与 agy-shell 实况一致性、流式夹具可行性均核实通过。
- 结论：⚠️ 通过但需修 → 本 change 无 P1 条目；P2 三项已修复。
- 实施放行：闸门已撤；探针/真机/烧额度 BLOCKED-ON-USER 硬门不绕过；串行合并纪律（messages 先合、responses rebase）。

## 修订明细（P2，均已落实）

1. design.md D3 表 `model` 行对齐现状：缺失/非字符串由准入层 `modelAuthGuard`（`shared/admission/src/admission/pipeline.ts:89-91`）直接 403 `model_not_allowed`，Anthropic 面按 D8 映射表转 `permission_error`；处理器仅留防御断言，不承诺 400 分支。同步修订 D3 守卫顺序段与 tasks 2.4 的 `model` 守卫表述。
2. design.md D7 与 specs/anthropic-messages-api/spec.md 补零 text delta 终态规则：上游 2xx 正常终态到达仍处 INIT 时，按最小合法序列补发 message_start→ping→content_block_start→content_block_stop→message_delta→message_stop（空文本回合），避免客户端挂到超时；`ping` 保留是因为 spec 既有「严格按序」要求钉死 ping 必发，与状态机 STARTED 动作一致。design D10 补空内容夹具一项。
3. proposal.md 对 `add-openai-responses-api`「其目录目前仅有 change 元数据」的过时表述，改为指向对方 design 的具体交集（`app.ts` 装配段、shared/admission 错误信封、两 change 串行合并——messages 先合、responses rebase 后合，评审 2026-12-28 裁定）；对方 proposal 已做互指。
