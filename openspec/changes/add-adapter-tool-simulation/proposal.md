# Proposal

> ✅ **立项评审通过（2026-12-28，受用户委托代评）**：四工件经独立评审并完成 P1 修订（结论见本目录 review-notes.md）。实施放行：巡检自动化/子代理可创建 worktree 实施本 change，但必须遵守——任务内 BLOCKED-ON-USER/BLOCKED-ON-现场/烧额度与真实凭据项仍是硬门不得绕过；真实外部调用一律 mock；同文件串行合并纪律照 proposal 执行；绝不 git push。

## Why

通道一 `services/assistant-adapter` 把 OpenAI 兼容 Chat Completions 转成 GE streamAssist v1 单轮文本请求。GE streamAssist 没有原生函数调用能力，`deploy/k8s/README.md`「试点形态的已知限制」节第 5 条 tools 段（约 455–458 行）明确记载「要支持工具调用，需要在 adapter 里做函数调用模拟，尚未立项」。

强需求来自本机 dsh 客户端（`@deepseek-ai/dsh` Web UI 127.0.0.1:3080，经九江 New API 调 `ge-streamassist`）：它的 LLM 层是 pi-ai，每次请求必带 `tools`，compat 配置没有关闭 tools 的开关（记忆 `jupiter-dsh-client-facts`）。提交 ea59a52 为此加了 `ADAPTER_DROP_UNSUPPORTED_PARAMS` 丢弃开关，试点部署已开启，dsh 能正常纯对话，但读写文件、执行命令等 agent 工具循环完全不生效。

协议侧已有可行基础：记忆 `jupiter-token-quota-experiment` 记录 streamAssist v1 直连返回可解析 SSE（answer/thought/text 帧），但响应无 usage，按次 `query_count=1` 计量；真实探针会消耗 Assistant 日池额度，必须设用户门与次数上限。

提示词中介模拟（把工具 schema 编码进提示词、约定模型输出工具调用块、adapter 解析为 OpenAI `tool_calls`）是 adapter 内唯一可行的函数调用路径，但有两个未验证风险：模型对约定语法的可靠遵循率未知；客户端回传的工具结果是不可信文本，可能伪造调用块或系统指令（与并行 change `harden-agy-runtime` #21 通道二工具结果注入是同类问题）。因此本 change 采用「阶段 0 探针先给 go/no-go 判据，过门才实施；不过门收缩为显式不支持能力声明」的门控提案，不在未验证前改写请求/响应主路径。

## What Changes

### 阶段 0：协议探针与 go/no-go（BLOCKED-ON-USER）

- 用录制 SSE 夹具与离线评测器验证流式状态机和解析器；真实 GE 探针（单次或小批请求）必须经用户单独确认并设请求次数上限，产出探针报告与量化 go/no-go 结论。
- 判据（2026-12-28 评审统一口径，与 tasks 0.6、design 判据节三处逐字同步）：Go=严格成功率 ≥90% 且负例误触发 0/5；灰区=成功率 80–90% 或 误触发 1/5 → 仅一次提示词修订 + ≤10 次复测，复测仍不达 Go 即 no-go；No-go=成功率 <80% 或 误触发 ≥2/5 或任一真实标记泄漏/伪造调用被接受。离线流式拆分 100% 正确与零标记泄漏是 Go 的前提项。

### A. 请求侧：提示词编码工具声明

- 新增 `tool-simulation` 协议模块：把 OpenAI `tools`/`tool_choice`（仅 `type:"function"`）编码为带版本标记的严格输出语法指令段，追加到现有 `query.text`；调用方原始 system 与消息文本只追加、不改写。
- 工具数量与序列化大小设硬上限，工具名做白名单字符校验；`tool_choice:"none"` 时不注入工具协议。

### B. 响应侧：流式解析与 OpenAI 帧

- 新增流式状态机，从 text 帧增量识别围栏式工具调用块（推荐 info string `jupiter-tool-call` + JSON），跨 SSE 分片缓冲，不向客户端泄漏标记与半截 JSON；thought 帧不参与调用解析。
- 命中后产出 OpenAI 流式 `delta.tool_calls` 帧（`index`/`id`/`type`/`function.name`/`function.arguments`）与 `finish_reason:"tool_calls"`；非流式产出 `message.tool_calls`。
- 畸形、未闭合、未知工具、超大块按恢复路径把缓冲内容还原为普通文本并以 `stop` 结束，同时计数，不静默丢弃模型输出。

### C. 回环：工具结果编码与注入隔离

- 客户端执行工具后在下一轮以 `role:"tool"` + `tool_call_id` 回传；adapter 无状态，从本轮消息内的 assistant `tool_calls` 历史派生待匹配 ID 集合，校验 `tool_call_id`，孤儿或非法 ID 返回 400 `invalid_request`，不发起上游请求。
- 工具结果以带边界标记的数据段 + JSON 字符串转义（`<`/`>` 等编码为 `\u003c` 形态）编码进上游请求，使结果文本无法闭合数据段、无法伪造新调用或系统指令。
- adapter 自身不执行任何工具、不发起工具相关网络请求或子进程；执行权完全在客户端，符合 OpenAI 工具语义。

### D. 开关、观测与兼容

- 新增 `ADAPTER_TOOL_SIMULATION_ENABLED`（缺省 `false`）与 `ADAPTER_TOOL_SIMULATION_CALLERS`（caller 灰度名单，缺省空，`*` 表示全部）；仅在开关开启且 caller 命中时模拟。关闭时 query.text 构造与上游交互路径与 ea59a52 逐字一致：丢弃模式丢弃 `tools` 并写 `x-jupiter-dropped-params`，否则 400；响应面新增的 `x-jupiter-tool-calling` 头与 `/v1/models` capabilities 字段属预期差异。
- 无 `tools` 的请求路径零行为变化，现有单测全部保持绿色。
- 不新增 shared/contracts 指标名、错误码或台账事件（仓库 config.yaml 冻结纪律）：复用既有 `jupiter_model_requests_total` 等指标与 `query_count=1` 台账，工具轮的解析/误触发信号走 adapter 本地结构化日志事件（低基数 reason 枚举、工具名白名单原名或 SHA-256 截断哈希，禁记 prompt、参数与工具结果正文）。
- `/v1/models` 模型对象追加 `capabilities.tool_calling`（`simulated`/`unsupported`）字段，聊天响应追加 `x-jupiter-tool-calling` 头，让调用方与探针结论可发现。

### E. no-go 收缩预案

- 探针判定 no-go 时，本 change 收缩为「显式声明不支持工具调用」：保留 ea59a52 丢弃模式，`/v1/models` 与 400 消息明确声明不支持函数调用，不合并模拟实现、不打开开关；探针报告与判据仍归档在本 change 目录。

## Non-goals

- adapter 内建工具执行器、MCP host、沙箱或任何工具侧网络/子进程调用：执行权归客户端。
- 通道二 agy 原生工具/ACP 工具循环：归 `harden-agy-runtime`（#21 注入防护原则可参考）、`add-seat-dispatch` 与 seat-agent/agy-shell，本 change 代码只在 `services/assistant-adapter/` 内。
- 服务端有状态会话存储或挂起工具轮 TTL：历史与待匹配调用由客户端在请求中重放，`sessionKey` 仍只做粘滞/缓存键。
- GE 多模态工具、`functions` 旧协议、`response_format` 支持：维持现状的拒绝/丢弃策略。
- 新增 shared/contracts 台账字段、错误码或 Prometheus 指标名：跨服务契约已由 add-platform-contracts 冻结；若 apply 期评审坚持新增 Prometheus 工具指标，必须另开契约变更，不在本 change 私加。
- 真实 dsh/New API 真机联调与任何集群操作：列为阶段 5 阻塞任务，需探针过门、用户批准与现场窗口。

## Capabilities

### New Capabilities

- `channel1-tool-calling`: 通道一 assistant-adapter 的提示词中介工具调用模拟能力，覆盖工具声明编码、流式 `tool_calls` 帧、客户端工具结果回环、注入隔离、畸形输出恢复、开关灰度与无 tools 不回归、adapter 不执行工具边界、计量脱敏，以及探针未过门时的显式不支持声明。

除新增 `channel1-tool-calling` capability 外，本 change 另含一条对已归档 `assistant-adapter` 主 spec 的 MODIFIED delta（specs/assistant-adapter/spec.md）：把「不支持的请求参数/丢弃模式」场景限定为模拟关闭态，模拟开启时 `tools`/`tool_choice` 改走本 capability 的工具语义；模拟关闭态行为与原文语义一致。

## Impact

- 代码目录（apply 期，过门后）：默认仅 `services/assistant-adapter/`，新增 `src/protocol/tool-simulation/`（编码、全文解析、流式状态机、语法常量）、配置项、executor/openai-response/app 接线、对应 unit/integration 测试与 README。
- 部署：`deploy/k8s/README.md`「试点形态的已知限制」节第 5 条 tools 段（约 455–458 行）的「尚未立项」说明需更新为探针结论与开关用法；`deploy/k8s/assistant-adapter.yaml` 仅在用户批准真机灰度后追加开关环境变量，缺省不开启。
- 契约：默认零 shared/contracts 改动；台账仍为每上游尝试一条 `query_count=1` 事件，客户端驱动的每个工具轮是独立 HTTP 请求与独立台账事件，请求内重试仍按 `attempt_no` 如实记录。
- 成本与额度：阶段 0 真实探针与阶段 5 真机联调消耗 Assistant 日池（每次上游查询 `query_count=1`），必须有用户单独确认、次数上限与当日池余量检查。
- 测试：vitest 纯函数单测、录制 SSE 夹具回放、fastify inject 集成（OpenAI SSE 帧快照）、安全注入用例；不引入新测试栈。
- 并行 change：与 `harden-agy-runtime` 无目录交叉（后者改 `services/agy-shell/`、`services/seat-agent/` 与可选 contracts）；若该 change 先合并 contracts 指标条目，本 change 不消费、不冲突。
