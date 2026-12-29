# 评审记录（2026-12-28）

- 评审方式：受用户委托代评（协议面域组）；错误码三处锁步机制、usage 黄金例与 agy-shell 实况一致性、流式夹具可行性均核实通过。
- 结论：⚠️ 通过但需修 → P1（本 change 条目）已修复；P2 三项已修复。
- 实施放行：闸门已撤；探针/真机/烧额度 BLOCKED-ON-USER 硬门不绕过；串行合并纪律（messages 先合、responses rebase）。

## 修订明细

### P1（已修复）

4. Non-goals 与错误信封方案矛盾：proposal Non-goals 保留并强化「chat 路径的错误映射与字节直通保持原样」为明确承诺（shared/admission 全局信封零改动）；design D8 与 tasks 4.2 改为默认方案=路由级 errorHandler（仅 `/v1/responses` 路由改 401 `authentication_error`/429 `rate_limit_error` 信封），shared/admission 全局信封增量（`param` 键、默认 type 细化）从本期移除、登记为后续可选任务（实施须独立评审并跑 assistant-adapter 回归）。联动修订：proposal What Changes/Dependencies/Impact、design Risks 两条、tasks 实施纪律行与 5.2。

### P2（已修复）

5. tasks 5.5 真机 BLOCKED-ON 从「add-seat-dispatch 4.2-4.5」统一为「add-seat-dispatch 5.2 通过（New API 渠道「璇坐席」真机绿）」；同步 proposal Impact、design D10 真机验收与 tasks 实施纪律行，消除三处口径漂移。
6. proposal 对 `add-anthropic-messages-api`「仅有元数据」改为具体交集表述（`app.ts` 装配段、shared/admission 错误信封消费、串行合并——messages 先合、本 change rebase 后合），与对方 proposal 互指。
7. specs/openai-responses-api/spec.md 需求正文「MUST `status:"completed"`」改为「MUST 终态 `status` 为 `completed`（正常结束）或 `incomplete`（截断，见下场景）」，与截断场景消除自相矛盾。
