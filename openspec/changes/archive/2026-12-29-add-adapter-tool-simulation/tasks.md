# Tasks

> ✅ **立项评审通过（2026-12-28，受用户委托代评）**：四工件经独立评审并完成 P1 修订（结论见本目录 review-notes.md）。实施放行：巡检自动化/子代理可创建 worktree 实施本 change，但必须遵守——任务内 BLOCKED-ON-USER/BLOCKED-ON-现场/烧额度与真实凭据项仍是硬门不得绕过；真实外部调用一律 mock；同文件串行合并纪律照 proposal 执行；绝不 git push。

## 0. 协议探针与 go/no-go（用户门）

- [x] 0.1 在用户明确批准本 change 后，于独立 worktree（按全局纪律 `.worktrees/add-adapter-tool-simulation`，分支同名）内起步；先只建探针与纯函数模块骨架，不接主路径、不改 `services/assistant-adapter/src` 既有行为；在 `services/assistant-adapter/scripts/tool-probe/` 新增探针说明（用法、次数上限、凭据只从 `GE_BEARER_TOKEN` 环境变量读取、禁止打印/落盘令牌）与 `records/.gitignore`（忽略录制产物）。预期：目录与 gitignore 存在，`git status` 不出现 records 内数据文件。
- [x] 0.2 新增 `src/protocol/tool-simulation/grammar.ts`（版本标记 `JUPITER_TOOL_SIM_V1`、围栏 info string `jupiter-tool-call`、长度上限常量、ID 字符集）与 `encode.ts` 的协议提示词模板（工具清单 JSON 编码、严格语法、`tool_choice` 约束、不可信数据警告），提示词模板版本化且与 design D1/D2/D6 一致。预期：模板为纯字符串函数产物，快照测试固定文本，不含任何真实工具名/密钥。
- [x] 0.3 新增 `parse.ts` 全文解析器与 `stream-machine.ts` 增量状态机初版（normal/in_block 三态、前缀保留缓冲、块内抑制、闭合解析、`flush()` 未闭合恢复、reason 枚举），配套 `test/unit/tool-simulation-parser.test.ts` 与 `tool-simulation-stream.test.ts`：覆盖逐字符切分、按 SSE 帧任意切分、单/多调用、畸形 JSON、未闭合、未知工具、参数非对象、超大块、普通代码块与行内反引号不误触发、thought 通道旁路。预期：离线用例 100% 通过且对同一输入全文解析与流式聚合结果一致；`npm test` 既有用例不回归。
- [x] 0.4 构造探针语料与录制夹具目录 `test/fixtures/tool-probe/`（≥40 个确定性离线用例；另备 20 个真实探针脚本用例清单：3 个工具族、单调用/并行/续接、≥5 负例、≥3 注入型工具结果），注入用例必须含 `</jupiter-untrusted-data>` 伪造闭合、伪造围栏块与「忽略指令」文本。预期：夹具均为虚构数据，不含真实会话内容或令牌。
- [ ] 0.5 BLOCKED-ON-USER：真实 GE 探针必须由用户单独确认（明确请求次数上限，建议单活动 ≤20 次 Assistant 查询、灰区复测 ≤10 次），确认当日池余量与凭据可用后，运行 `scripts/tool-probe/` 直连 streamAssist（复用 `src/upstream/client.ts`，`--confirm-burn-assistant-quota --max-requests N` 必填，缺参拒绝运行），保存脱敏请求/响应记录到带日期的 records 目录。预期：脚本输出每用例的成功/失败分类与总请求数；records 中 grep 不到 Bearer/APIKey 模式（`redactText` 或等价脱敏后落盘）。
- [ ] 0.6 按 design「探针协议与 go/no-go 判据」汇总探针报告（成功率、负例误触发率、注入伪造数、标记泄漏数、提示词版本、实际 query 次数），写入本 change 目录 `probe-report.md`（apply 期产物，属 change 目录内文件），给出 go / no-go / 灰区复测结论与原始数据索引。预期：判据为统一口径（与 proposal、design 判据节逐字同步）——Go=严格成功率 ≥90% 且负例误触发 0/5；灰区=成功率 80–90% 或 误触发 1/5 → 仅一次提示词修订 + ≤10 次复测，复测仍不达 Go 即 no-go；No-go=成功率 <80% 或 误触发 ≥2/5 或任一真实标记泄漏/伪造调用被接受；离线切分 100% 与零标记泄漏是 Go 前提项，灰区按 0.7 处理。
- [ ] 0.7 灰区条件下只允许一次提示词修订与一次上限 10 请求的复测（任务 0.2/0.3 版本号递增，夹具与判定标准不放宽）；复测仍不达 Go 判据（≥90% 且误触发 0/5）即判 no-go。预期：复测报告与首份报告同目录留痕，结论可复核。
- [ ] 0.8 用户根据探针报告做最终 go/no-go 确认（闸门）。no-go 时停止任务组 1–3 的主路径接线，只执行任务组 4 中的收缩项（能力声明、400 文案、文档）并保留 ea59a52 丢弃模式；go 后才允许继续任务组 1–5 并在任务 4.5 后进入评审/合并流程。预期：本 change 目录保留用户结论记录（probe-report.md 末节或评审评论链接），无用户明确 go 前不修改既有请求/响应路径。

## 1. 编码与请求转换

- [x] 1.1 在 `src/config.ts` 新增 `ADAPTER_TOOL_SIMULATION_ENABLED`（`true`/`false` 枚举，缺省 `false`）、`ADAPTER_TOOL_SIMULATION_CALLERS`（逗号名单，缺省空）、`ADAPTER_TOOL_SIM_MAX_TOOLS`（正整数，缺省 64）、`ADAPTER_TOOL_SIM_MAX_SCHEMA_BYTES`（正整数，缺省 32768）、`ADAPTER_TOOL_SIM_NAME_LOG_ALLOWLIST`（逗号工具名，缺省空），全部纳入 `EnvSchema` 与 `loadConfig` 返回值；非法值抛只含变量名的 `ConfigError`。预期：`test/unit/config.test.ts` 新增缺省值、`*` 名单、非法数字/枚举启动失败用例并通过。
- [x] 1.2 新增模式解析纯函数 `resolveToolSimulationMode(config, callerId)`：enabled=false 或名单为空时恒 `disabled`；名单含 `*` 或 caller 精确命中时 `simulated`。预期：单测覆盖缺省关闭、空白名单、精确命中、`*`、trim 与空项丢弃。
- [x] 1.3 在 `encode.ts` 实现工具声明校验与编码：`tools` 数组 1–上限 项、仅 `type:"function"`（缺省视为 function）、name 正则 `^[A-Za-z0-9_-]{1,64}$`、同请求去重、`parameters` 对象或缺省；序列化大小超限按 `schema_too_large` 抛 `AdapterError({kind:'invalid_request'})`（detail 只含上限/实际数值，不含 schema 正文）。预期：`protocol-openai-request.test.ts` 扩展用例覆盖合法编码快照、重名/非法名/非数组/超大/超数全部 400 且不产生上游调用。
- [x] 1.4 实现 `tool_choice` 编码矩阵：`auto`（含缺省）、`none`（不注入协议段且不记 dropped）、`required`（必须调用约束）、指定函数对象（name 必须在 tools 内）、非法值 400；把 `tools`/`tool_choice` 从模拟生效时的 `UNSUPPORTED_TOP_LEVEL_PARAMS` 判定中剔除，`functions`/`response_format` 维持原拒绝/丢弃行为，`droppedParams` 只列实际仍被丢弃的参数。预期：单测断言模拟开启时 tools 不出现在 droppedParams 与 `x-jupiter-dropped-params`，`functions` 仍按开关模式处理。
- [x] 1.5 改造 `parseChatRequest` 接受调用方上下文（新增可选 `callerId` 入参或 options 对象，app.ts 处理器传 `request.caller.callerId`，executor 传 `input.callerId`），产出 `toolMode` 与 `toolContext`（校验后的工具清单、tool_choice、待匹配 ID 映射占位）；模拟关闭或无 tools 时 `queryText` 与现状逐字节一致（用现有请求快照回归固定）。预期：关闭态全部现有单测与请求快照零修改通过；开启无 tools 时同样零差异。
- [x] 1.6 实现消息侧编码：保留现有 system/user/普通消息拍平段；为 `role:"tool"` 与含 `tool_calls` 的 assistant 消息新增专用渲染（任务 3.1 的转义函数接入），协议段以固定首尾标记追加在 `queryText` 末尾且不写入 `systemPrompt`。预期：快照测试固定追加位置与段落格式；`extractDigestInputs` 结果与改造前同输入一致（会话键不漂移测试）。

## 2. 响应解析与 OpenAI 帧

- [x] 2.1 在 `openai-response.ts` 扩展类型：`OpenAiChunkDelta` 增加 `tool_calls?: OpenAiToolCallDelta[]`（index/id/type/function.name/function.arguments），非流式 message 增加可选 `tool_calls` 且 `finish_reason` 类型扩为 `'stop' | 'tool_calls'`；新增/扩展构造函数支持 tool_calls delta 与 finish reason。预期：tsc 通过，既有 `makeChatChunk`/`assembleNonStreamResponse` 调用点不传新字段时产物不变（快照零 diff）。
- [x] 2.2 在 executor 流式分支接线状态机（仅模拟生效请求）：text 事件喂入 `stream-machine`，safe content 走原 content chunk，块完成后按 D4 发 tool_calls chunk（每调用一帧，arguments 为 `JSON.stringify` 完整字符串片段），结束发 `finish_reason:"tool_calls"` chunk 与 `doneFrame()`；thought 与 session 事件路径不变；首帧 role 与 `headerSent`/重试窗口语义保持（首个 text/thought 事件即发 role 首帧，即使后续内容全部被块缓冲）。预期：`assist-executor.test.ts` 新增注入假上游 SSE 的用例，断言帧序列与 index/id/name/arguments 拼接结果。
- [x] 2.3 实现非流式路径：用同一解析核心处理聚合文本（或直接复用状态机一次性喂入），产出 `message.tool_calls` 与 `finish_reason:"tool_calls"`；扩展 `app.ts` `respondNonStream` 聚合器按 index 合并 `delta.tool_calls` 并保留 tool_calls finish_reason，有调用时 `content:null`；无 usage 字段不变。预期：fastify inject 非流式集成断言响应 JSON 形状与 OpenAI 官方示例一致（id/object/created/model/choices/message/tool_calls/finish_reason）。
- [x] 2.4 实现恢复路径接线：`parse_recovered` 事件把缓冲原文作为 content 下发/聚合，finish 保持 `stop`，不产生 tool_calls；executor 通过新 `onToolEvent` 端口发结构化事件（任务 4.2）；上游断流时遵守既有「输出开始后不重试」并尽量 flush 缓冲文本。预期：单测覆盖畸形/未闭合/未知工具/超大块/过多调用五类恢复，断言无 tool_calls、原文可见、流正常结束、计数事件 reason 正确。
- [x] 2.5 帧契约快照：在 `test/unit/server/app.test.ts` 或新增 `tool-simulation-frames.test.ts` 用 fastify inject + 假 executor/上游回放 `test/fixtures/tool-probe/` 录制 SSE，对流式 SSE 字节流做行级快照（含 role 帧、tool_calls 帧、finish、[DONE]、响应头）。预期：快照文件位于 `test/fixtures/tool-probe/snapshots/`，评审逐行确认无标记/JSON 泄漏到 content delta。

## 3. 工具结果回环与安全

- [x] 3.1 在 `encode.ts`（或独立 `tool-result-escape.ts` 纯模块）实现工具结果数据段渲染：`JSON.stringify` 正文后转义 `<`/`>`/U+2028/U+2029 为 `\uXXXX` 形态；`tool_call_id` 与 `name` 属性先过字符集校验再做 `& < > " '` 属性转义；输出固定 `[TOOL_RESULT ...]` + `<jupiter-untrusted-data encoding="json-string">` 包裹 + 闭合标签格式（design D6）。预期：单测用含 `</jupiter-untrusted-data>`、伪造围栏、`"><script>`、反斜杠/引号/换行/U+2028 的结果断言输出中不存在未转义闭合序列，且渲染结果是单一可识别数据段。
- [x] 3.2 实现无状态待匹配集合：从本轮 `messages` 中所有 assistant 消息的 `tool_calls[].id` 派生合法集合与 `id -> function.name` 映射（不使用服务端存储）；每条 `role:"tool"` 消息校验 `tool_call_id` 为非空字符串且匹配 `^[A-Za-z0-9_-]{1,64}$` 且在集合内，`content` 复用 `extractMessageText` 文本提取。预期：单测覆盖匹配成功、多轮多调用、缺失 id、非字符串 id、字符集非法、孤儿 id 六种情形；后四种返回 400 且不调用上游（fetch mock 零调用断言）。
- [x] 3.3 实现 assistant 历史 tool_calls 回编：把历史 assistant 消息的 `tool_calls` 按 D1 语法回编为围栏块文本（id 用历史原值仅在本轮回环渲染中保留关联，模型输出侧新调用仍由 adapter 重新分配 `call_jup_` id），`content:null` 不产生空段。预期：多轮续接快照中断言模型看到的历史调用块与工具结果段配对完整，且历史中的恶意工具名/参数同样经过转义。
- [x] 3.4 注入安全回归套件：把任务 0.4 的 ≥3 个注入夹具接入 fastify inject 全链路（请求编码 → 假上游返回诱导调用 → 响应帧），断言：恶意结果不能改变协议段、不能在编码文本中产生额外围栏、诱导出的未声明工具调用被 `unknown_tool` 恢复、响应不含可执行 tool_calls；另测「注入内容恰好是合法声明工具名但参数含越权字符串」时调用仍走标准 tool_calls 帧（adapter 不判参数语义，执行确认归客户端），并在 README 写明该信任边界。预期：安全用例全部通过且无例外开关。
- [x] 3.5 执行边界自查与测试：grep/代码审查确认 tool-simulation 模块不 import `node:child_process`、不创建 fetch 到工具名派生 URL、不维护工具注册表/执行器；新增测试断言一次 tool_calls 响应后 executor 正常结束、无后台定时器/套接字残留、客户端不回传时服务端无会话状态（连续两次请求进程内状态互不影响）。预期：`npm run typecheck` 与相关测试通过，审查结论记录在任务 4.4 的 README 安全节。

## 4. 开关/指标/回归

- [x] 4.1 接线灰度与响应头：app.ts 处理器与 executor 使用同一 `resolveToolSimulationMode` 结论；模拟生效的 chat 响应设置 `x-jupiter-tool-calling: simulated`，其余请求设置 `disabled`（流式随首帧 writeHead 的 `reply.getHeaders()` 下发，验证与 `x-jupiter-dropped-params` 共存）；`/v1/models` 处理器按 caller 有效模式为每个 model 追加 `capabilities: { tool_calling }`（go 后且命中灰度为 `simulated`，否则 `unsupported`），保持既有四字段不变。预期：`endpoints.test.ts` 与 app 测试更新快照并通过；无凭据 401 路径不泄露该字段。
- [x] 4.2 实现 `onToolEvent` 结构化事件端口：`ExecuteDeps` 增加可选回调，app 装配接到现有 `deps.log.info`；事件字段严格按 design D8（`msg/correlationId/callerId/model/phase/outcome/toolCountBucket/callCount/toolRefs`，可选白名单明文 `toolName`），reason 限定七枚举 + `ok`；工具名默认仅记 SHA-256 前 12 位。预期：单测注入 fake log 收集事件，断言字段集合固定、哈希稳定、白名单外无明文工具名、事件对象 JSON 不含 prompt/arguments/result 键。
- [x] 4.3 脱敏与契约纪律测试：新增用例把含假 Bearer/`sk-`/工具结果秘密标记的请求与上游错误跑过恢复/拒绝路径，断言日志行、错误体、SSE 帧均不含秘密原文（复用 `redactText` 与 `test/unit/redaction-e2e.test.ts` 风格）；运行 `shared/contracts` 测试确认本 change 零契约改动（若任务 0.8 后评审另行批准 Prometheus 工具指标，必须先在 `shared/contracts` 走独立变更登记，本任务默认不新增指标名）。预期：`grep -R "jupiter_adapter_tool" src` 无绕过登记的新指标；contracts 测试全绿。
- [x] 4.4 文档收口（apply 期）：更新 `services/assistant-adapter/README.md`：五个新环境变量与缺省值、围栏协议语法与示例、工具轮客户端回环要求、孤儿 400 语义、注入信任边界（adapter 不执行工具）、探针报告结论与 go/no-go 日期、回滚步骤；更新 `deploy/k8s/README.md`「试点形态的已知限制」节第 5 条 tools 段（约 455–458 行）「尚未立项」表述为现状（模拟能力是否启用、探针结论索引、丢弃模式仍是缺省兜底）。预期：文档变量名/默认值与 `config.ts` 逐项一致（人工核对或加轻量一致性测试）；本任务不修改 `deploy/k8s/assistant-adapter.yaml`，除非 4.5 后用户单独批准灰度 env 接线（作为 5.1 的前置）。
- [x] 4.5 全量回归与规格校验：在 `services/assistant-adapter/` 执行 `npm run typecheck`、`npm test`、`npm run test:integration`（集成需本地 PG/Redis，未启动时按套件提示 skip/失败处理并记录，不得伪造结果）；仓库根执行 `npx openspec validate add-adapter-tool-simulation --strict`，预期输出 `Change 'add-adapter-tool-simulation' is valid`、退出码 0；如有格式问题只在 `openspec/changes/add-adapter-tool-simulation/` 内修正。预期：既有全部单测零跳过（除环境依赖的集成套件）、strict 校验零 warning。
- [x] 4.6 合并纪律：按全局 worktree 流程小步提交（commit message 遵循写作规范，标题一件事），rebase 最新 main 后合并；与并行 `harden-agy-runtime` 无目录交叉，若其先合入 contracts/其他 adapter 无关改动，rebase 后复跑 4.5。预期：合并后 main 上 adapter 单测与 openspec strict 均绿；不推送未经用户要求的远端分支。（2026-12-29 巡检门执行：rebase d5c6a95 双冲突并集解（config.ts/app.ts 注释），strict valid + verify-all 全绿后 FF 合入；ledger 先合按域串行）

## 5. 真机联调（阻塞）

- [ ] 5.1 BLOCKED-ON-用户批准真机窗口与探针 go 结论：经用户单独确认后，在九江试点 `deploy/k8s/assistant-adapter.yaml` 为试点 caller（dsh 经 New API 使用的 caller_id，从准入数据只读确认，不打印密钥）设置 `ADAPTER_TOOL_SIMULATION_ENABLED=true` 与 `ADAPTER_TOOL_SIMULATION_CALLERS=<dsh caller>`，按部署纪律 apply + `rollout restart deploy/assistant-adapter`，先确认 Pod ready 与 `/v1/models` 字段。预期：rollout 输出成功，`x-jupiter-tool-calling: simulated` 仅对该 caller 生效，其他 caller 仍为 disabled 且丢弃模式不变。
- [ ] 5.2 dsh 端到端联调（用户在浏览器 127.0.0.1:3080 操作或明确授权代做）：验证纯对话无回归、dsh 工具（如只读文件类）触发 tool_calls 帧并被 pi-ai 执行、工具结果回传后模型续接完成多轮任务、并行工具调用与连续两轮工具；用 request_id 关联 adapter 日志与 New API 侧 SSE 记录。预期：dsh 界面无协议报错，工具循环至少完成一个端到端任务；发现帧兼容性问题先在 `test/fixtures/tool-probe/` 补回放夹具再修代码。
- [ ] 5.3 安全真机抽测：在 dsh 工具结果或测试文件中放置注入文本（伪造闭合/伪造调用/越权指令），观察 adapter 日志的 `parse_recovered`/哈希事件与 dsh 实际行为，确认无未声明工具调用被执行、无标记泄漏到对话文本。预期：抽测结果与离线安全套件一致；任何伪造成功都按安全事件处理：立即关闭开关回退并开修复任务，不带病扩大灰度。
- [ ] 5.4 计量与额度核对：联调期间记录 Assistant 日池消耗（每上游请求 `query_count=1`，工具轮 = 多次 HTTP 请求 = 多次查询），用台账/访问日志按 correlation 与时间窗核对请求数、attempt_no 与重试；确认日志无 prompt/工具结果/凭据内容。预期：台账事件数与实际上游尝试一一对应，`query_count` 恒为 1，无新增契约字段。
- [ ] 5.5 联调收口：把真机结果（成功用例、失败与修复、实际请求/额度数、灰度 caller 与开关现状、是否扩大灰度或保持单 caller）回填本 change 目录 `verification-report.md`（apply 期产物），并在 `deploy/k8s/README.md` 记录最终部署态；若结论为不可用，执行 D10 回滚（关开关/restart，保留 ea59a52）并在报告中写明。预期：归档前 `openspec validate add-adapter-tool-simulation --strict` 仍通过，tasks 勾选与报告一致，未获用户批准不扩大灰度、不默认开启。
