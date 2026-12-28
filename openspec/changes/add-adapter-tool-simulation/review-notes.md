# 评审记录（2026-12-28）

- 评审方式：受用户委托代评（协议面域组）；错误码三处锁步机制、usage 黄金例与 agy-shell 实况一致性、流式夹具可行性均核实通过。
- 结论：⚠️ 通过但需修 → P1（本 change 条目）已修复；P2 三项已修复/记录。
- 实施放行：闸门已撤；探针/真机/烧额度 BLOCKED-ON-USER 硬门不绕过；串行合并纪律（messages 先合、responses rebase）。本 change 的阶段 0 真实 GE 探针与阶段 5 真机联调仍需用户单独确认并烧 Assistant 日池额度，属硬门不得绕过。

## 修订明细

### P1（已修复）

8. 判据数字三处统一为单一口径，proposal 阶段 0、tasks 0.6（并同步 0.7 复测判据）、design 判据节逐字同步：Go=严格成功率 ≥90% 且负例误触发 0/5；灰区=成功率 80–90% 或 误触发 1/5 → 仅一次提示词修订 + ≤10 次复测，复测仍不达 Go 即 no-go；No-go=成功率 <80% 或 误触发 ≥2/5 或任一真实标记泄漏/伪造调用被接受。旧「误触发 ≤5%/≤1/5」双口径作废。

### P2（已修复/记录）

9. 新增 specs/assistant-adapter/spec.md：以 MODIFIED Requirements 整段复制主 spec「OpenAI 兼容对话接口」Requirement，把「不支持的请求参数/丢弃模式」场景限定为模拟关闭时 tools 出现即 400；模拟开启时走 channel1-tool-calling 的工具语义（见其 capability）。proposal Capabilities 节原「不声明 Modified Capabilities」表述同步改写，消除与新 delta 的自相矛盾。
10. design.md D2「模拟关闭时代码路径与 ea59a52 逐字节一致」限定为：query.text 构造与上游交互路径逐字一致；响应面新增 `x-jupiter-tool-calling` 头与 `/v1/models` 的 `capabilities.tool_calling` 字段属预期差异。proposal What Changes D 条同步。
11. proposal 对 `deploy/k8s/README.md`「385-388 行」的行号引用刷新为符号引用：「试点形态的已知限制」节第 5 条 tools 段（约 455–458 行，行号以 2026-12-28 实测为准）；design Context 与 tasks 4.4 的同源行号一并刷新。design D0「闸门原文已置于 proposal.md 与 tasks.md 顶部」随撤闸门改为指向放行说明，探针用户门不变。
