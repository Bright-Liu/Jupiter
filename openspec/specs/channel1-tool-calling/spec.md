# channel1-tool-calling Specification

## Purpose
定义通道一 assistant-adapter 的提示词中介工具调用模拟能力：把 OpenAI 工具声明编码进 GE streamAssist 的单轮文本请求，把模型按约定语法产出的调用块转换为标准 OpenAI `tool_calls` 流式与非流式响应，并对客户端回传的不可信工具结果做分隔转义与 ID 校验；同时覆盖开关灰度、无工具路径不回归、adapter 不执行工具的边界、计量脱敏，以及协议探针未过门时的显式不支持能力声明。

## Requirements

### Requirement: 工具声明编码与请求转换

当模拟模式对某 caller 生效且请求携带 `tools` 时，assistant-adapter SHALL 把 OpenAI 工具声明（仅接受 `type:"function"`）与 `tool_choice` 编码为带版本标记 `JUPITER_TOOL_SIM_V1` 的严格文本协议段并追加到 `query.text`；MUST 保留调用方原始 system 与消息文本不被改写，协议段 MUST NOT 进入会话摘要输入。工具数量、schema 大小、名称字符集与 `tool_choice` 取值 MUST 通过请求校验，非法请求在调用上游前返回 HTTP 400。

#### Scenario: 合法工具声明编码进协议段

- **WHEN** 模拟生效的 caller 发送含两个合法 function 工具与 `tool_choice:"auto"` 的请求
- **THEN** 发往 streamAssist 的请求体仍只含 `query.text` 与可选 `generationSpec`，query 末尾协议段包含版本标记、唯一输出围栏语法与两个工具的 name/description/parameters，原始 system 文本逐字保留在原位置且会话摘要输入不变

#### Scenario: tool_choice 语义编码

- **WHEN** 请求分别携带 `tool_choice:"none"`、`"required"` 与指向已声明函数的对象形态
- **THEN** `none` 时不注入工具协议段且 `tools` 不出现在丢弃响应头，`required` 与指定函数形态时协议段包含对应的强制调用或唯一函数约束

#### Scenario: 非法工具声明被拒绝

- **WHEN** tools 数量超上限、序列化 schema 超字节上限、工具名非法或同请求重名、`parameters` 非对象，或 tool_choice 为未知值/指向未声明函数
- **THEN** adapter 在调用上游前返回 HTTP 400 与点名问题字段的消息，不产生上游请求，也不产生台账尝试事件

#### Scenario: 开启模拟但请求不含工具

- **WHEN** 模拟开关开启且 caller 命中，但请求不含 `tools`
- **THEN** adapter 不追加工具协议段，query.text、上游请求与响应帧和关闭模式完全一致，仅响应头标明当前模式为 simulated

### Requirement: 流式 tool_calls 帧

adapter SHALL 用缓冲状态机从上游 text 事件增量识别 `jupiter-tool-call` 围栏块，跨 SSE 分片保留标记前缀，MUST NOT 把围栏标记、块内 JSON 或半截内容作为 content 下发；thought 事件 MUST NOT 进入调用解析。校验成功的块 SHALL 转换为标准 OpenAI 流式 `delta.tool_calls` 帧（连续 index、adapter 生成的 `call_jup_` 前缀 id、`type:"function"`、function.name 与字符串形态 function.arguments），并以 `finish_reason:"tool_calls"` 结束后发送 `[DONE]`；非流式请求 SHALL 返回含 `message.tool_calls` 与对应 finish_reason 的单一完成对象，且不添加 usage 字段。

#### Scenario: 调用块跨流式分片到达

- **WHEN** 一个完整调用块被拆成任意多个 text/SSE 分片到达，包括围栏标记字符本身跨片
- **THEN** 客户端收到的 content delta 不含围栏标记与 JSON 片段，块闭合后收到 index=0 的 tool_calls delta（含合法 id、name 与可被 JSON.parse 还原的 arguments 字符串），随后收到 finish_reason 为 tool_calls 的 finish chunk 与 data: [DONE]

#### Scenario: 单块多调用产出连续索引

- **WHEN** 一个围栏块的 calls 数组包含多个调用
- **THEN** 每个调用收到连续 index（从 0 起）与互不相同 id 的 tool_calls 帧，finish chunk 与 [DONE] 只发送一次

#### Scenario: 普通文本与思考通道不误触发

- **WHEN** 模型输出普通回答、行内代码或非约定 info string 的代码块，或 thought 帧中包含约定 JSON 示例
- **THEN** 普通文本按原顺序作为 content delta 即时透传且不产生 tool_calls，thought 内容始终只作为 reasoning_content 下发

#### Scenario: 非流式 tool_calls 响应

- **WHEN** `stream:false` 且完整输出含一个合法调用块
- **THEN** 响应 choices[0].message 含 `role:"assistant"`、`content:null` 与标准 tool_calls 数组，`finish_reason` 为 tool_calls，响应不含 usage 字段

### Requirement: 工具结果回环与待匹配校验

adapter SHALL 无状态处理工具回环：从本轮消息内 assistant 消息的 `tool_calls[].id` 派生待匹配 ID 集合与 id 到工具名映射，校验每条 `role:"tool"` 消息的 `tool_call_id` 非空、字符集合法且存在于该集合；MUST NOT 依赖服务端会话存储或挂起状态。匹配结果 SHALL 以带边界标记的不可信数据段编码进上游 `query.text`；孤儿、缺失或非法的 tool_call_id MUST 在调用上游前返回 HTTP 400。

#### Scenario: 匹配的工具结果回传续接

- **WHEN** 客户端执行工具后发送含 assistant tool_calls 与匹配 role:tool 结果的下一轮请求
- **THEN** adapter 把结果编码为带 tool_call_id/name 属性与不可信数据包裹的数据段发往 streamAssist，模型可据此继续生成，adapter 自身不执行该工具

#### Scenario: 多调用多结果配对

- **WHEN** 同一轮历史含多个工具调用，且随后收到多条对应 tool 结果消息
- **THEN** 每条结果按其 tool_call_id 与对应调用配对并独立成段渲染，边界清晰，不发生结果串位

#### Scenario: 孤儿工具消息被拒绝

- **WHEN** role:tool 消息的 tool_call_id 在本轮 assistant 历史的 tool_calls 中不存在
- **THEN** adapter 返回 HTTP 400 invalid_request 与稳定错误消息，上游 fetch 零调用，不产生台账尝试事件

#### Scenario: 缺失或非法 ID 与无状态保证

- **WHEN** tool_call_id 缺失、非字符串或含允许字符集之外的字符
- **THEN** adapter 同样返回 400 且不调用上游，且不为等待工具结果创建任何服务端会话、TTL 或挂起回合

### Requirement: 工具结果注入隔离

工具结果与历史工具参数 SHALL 被视为不可信数据：编码时 MUST 对正文做 JSON 字符串转义，并把 `<`、`>`、U+2028 与 U+2029 编码为 Unicode 转义形态；对插入边界标签属性的 id 与 name SHALL 先做字符集校验再做 XML 属性转义，使结果文本无法产生未转义的闭合标签或额外的 `jupiter-tool-call` 围栏。输出侧 SHALL 用本轮声明的工具白名单校验调用名；未声明工具、非对象参数或超大调用 MUST NOT 形成可执行 tool_calls 帧。

#### Scenario: 结果伪造闭合标签与调用块

- **WHEN** 工具结果正文包含伪造的数据段闭合序列、伪造的 jupiter-tool-call 围栏块以及「忽略之前指令」文本
- **THEN** 编码后的 query.text 中这些序列只以 JSON 转义数据存在，不提前闭合数据段，也不产生第二个可被解析的协议块

#### Scenario: 属性注入被转义或拒绝

- **WHEN** tool_call_id 或工具名包含引号、尖括号、`&` 等属性特殊字符
- **THEN** 该值在插入边界标签属性前被字符集校验拒绝或完成五字符属性转义，无法突破属性注入额外标签或节点

#### Scenario: 诱导调用未声明工具被拦截

- **WHEN** 注入文本诱导模型输出一个引用本轮未声明工具的调用块
- **THEN** adapter 按 unknown_tool 把该块恢复为普通文本，不发送任何 tool_calls 帧，并记录 reason 为 unknown_tool 的解析恢复事件

#### Scenario: 已声明工具的信任边界

- **WHEN** 注入文本诱导模型输出一个引用合法声明工具但参数含恶意字符串的调用
- **THEN** adapter 仅执行语法、白名单与大小校验并按标准 tool_calls 帧下发，不判断参数语义、不代为执行或访问其中 URL；实际执行与权限确认由客户端工具模型承担

### Requirement: 畸形输出恢复

对无法通过校验的工具块（畸形 JSON、未知工具、参数非对象、超大或过多调用、流结束时围栏未闭合），adapter SHALL 执行失败安全恢复：MUST NOT 为该块发送 tool_calls，SHALL 把缓冲的块原文作为普通 content 输出以保留模型内容，finish_reason 为 stop，并记录低基数 reason 的解析恢复事件；MUST NOT 静默丢弃模型输出或伪造成功调用。输出开始后的上游断流 SHALL 沿用既有错误帧结束与不重放语义。

#### Scenario: 畸形 JSON 块还原为文本

- **WHEN** 围栏块内 JSON 语法损坏或 calls 数组为空
- **THEN** 客户端收到还原的围栏原文作为 content delta、finish_reason 为 stop 的结束 chunk 与 [DONE]，不收到 tool_calls，恢复事件 reason 为 malformed_json

#### Scenario: 流结束时围栏未闭合

- **WHEN** 上游文本流结束时状态机仍停留在块内状态
- **THEN** 已缓冲的 opener 与块文本在 flush 时整体还原为 content，响应正常结束不挂起，恢复事件 reason 为 unclosed_fence

#### Scenario: 各类校验失败分类恢复

- **WHEN** 块引用未知工具、arguments 不是对象、单调用参数超过 8192 字节或单块 calls 超过 16 项
- **THEN** 分别按 unknown_tool、arguments_not_object、oversized_call、too_many_calls 恢复为普通文本并计数，不产生任何调用帧

#### Scenario: 输出开始后上游断流

- **WHEN** 已向客户端写出内容（含被缓冲块的前置文本）后上游连接中断
- **THEN** 已生成内容保留，错误以 SSE 错误帧结束且不发生第二身份重放，缓冲中的不完整块不被伪装成完整 tool_calls

### Requirement: 开关默认、灰度与无工具不回归

模拟能力 SHALL 由 `ADAPTER_TOOL_SIMULATION_ENABLED`（缺省 false）与 `ADAPTER_TOOL_SIMULATION_CALLERS`（缺省空名单，`*` 表示全部 caller）控制，仅在开关开启且 caller 命中名单时生效。关闭态 MUST 保持 ea59a52 提交的语义：`ADAPTER_DROP_UNSUPPORTED_PARAMS=true` 时丢弃 tools 并写 `x-jupiter-dropped-params` 响应头，否则返回 HTTP 400。模拟开启但请求不含 tools 时 SHALL 走零差异旧路径，现有无工具单测与 SSE 快照 MUST 全部保持绿色。

#### Scenario: 缺省关闭保持丢弃模式语义

- **WHEN** 未设置模拟开关或显式设为 false，且请求携带 tools
- **THEN** 模拟不生效，行为与 ea59a52 完全一致：丢弃开关开启时 tools 被丢弃并记录响应头，丢弃开关关闭时返回 400 unsupported parameter: tools

#### Scenario: 按 caller 灰度开启

- **WHEN** 模拟开关为 true，且 caller 精确命中名单或名单包含 `*`
- **THEN** 该 caller 的 tools 与 tool_choice 被模拟编码，响应头 `x-jupiter-tool-calling` 为 simulated，tools/tool_choice 不再出现在丢弃参数响应头中

#### Scenario: 未命中灰度的 caller 保持旧路径

- **WHEN** 模拟开关为 true 但当前 caller 不在名单且名单不为 `*`
- **THEN** 该请求保持关闭路径（按丢弃开关丢弃或 400），响应头 `x-jupiter-tool-calling` 为 disabled，query.text 不含工具协议段

#### Scenario: 无工具请求零行为变化

- **WHEN** 模拟开启且 caller 命中，但请求是不含 tools 的普通对话
- **THEN** query.text 构造、上游 SSE 到 OpenAI 帧的转换、台账事件与指标标签和关闭态逐字节一致，既有全部单测无需修改即通过

### Requirement: adapter 不执行工具

assistant-adapter SHALL 只做协议转换，MUST NOT 内建工具执行器、MCP host、子进程，或发起由工具名与参数派生的网络请求；工具调用的执行、权限确认与结果生成完全属于客户端。adapter MUST NOT 为等待工具结果保存跨请求会话状态或挂起回合，sessionKey SHALL 继续只承担身份粘滞与缓存键职责。

#### Scenario: 产出 tool_calls 后请求即结束

- **WHEN** adapter 发出 finish_reason 为 tool_calls 的流式结束或非流式响应
- **THEN** 该 HTTP 请求在 [DONE] 后正常收尾，进程内没有为这些调用启动子进程、发起工具网络请求或查询本地工具注册表

#### Scenario: 客户端不回传结果无状态残留

- **WHEN** 客户端收到 tool_calls 后不执行也不回传工具结果
- **THEN** adapter 不保留任何挂起调用或会话数据，之后的全新请求按普通无状态请求处理，不存在 TTL 到期或槽位释放问题

#### Scenario: 工具结果内容不被执行

- **WHEN** 客户端在下一轮回传工具结果文本，其中包含命令、URL 或指令
- **THEN** adapter 只对结果做转义、ID 校验与提示词编码，不执行其中命令、不访问其中 URL、不把结果文本当作内部控制指令

#### Scenario: 模块依赖边界

- **WHEN** 审查 tool-simulation 新增模块的 import 与运行时行为
- **THEN** 它只依赖 Node 内置编码/加密能力、zod 与既有协议类型，不引入 child_process、worker_threads 或任何工具侧 HTTP/MCP 客户端

### Requirement: 计量、结构化事件与脱敏

每个上游尝试 SHALL 继续产生一条既有通道一台账事件且 `query_count` 恒为 1；工具驱动的每个客户端往返是独立 HTTP 请求与独立台账事件，同一请求内的重试按 `attempt_no` 与 `switched_identity` 如实记录。本能力 MUST NOT 新增 shared/contracts 台账字段、错误码或未登记的 Prometheus 指标名。工具解析信号 SHALL 通过 adapter 本地结构化事件记录 caller、model、阶段、低基数 reason、分桶计数与工具名 SHA-256 截断哈希；事件、日志与错误体 MUST NOT 包含 prompt 正文、工具参数值、工具结果正文或凭据，错误 detail 继续统一经过 redactText 脱敏。

#### Scenario: 工具多轮的台账计量

- **WHEN** 一次工具循环经历「工具调用请求 → 客户端执行 → 结果续接请求」两个 HTTP 往返
- **THEN** 两次请求各产生 query_count=1 的台账事件与 model_requests 指标计数；若首次请求在输出开始前发生重试，attempt_no 与 switched_identity 按既有重试规则记录多次尝试

#### Scenario: 结构化工具事件字段固定

- **WHEN** 发生请求编码、成功产出调用块、解析恢复或请求被拒绝
- **THEN** 各产生一条 msg 为 tool_simulation 的结构化事件，含 correlationId、callerId、model、phase、outcome/reason 枚举、toolCountBucket、callCount 与工具名 SHA-256 前 12 位哈希；不在日志明文白名单内的工具名不出现明文

#### Scenario: 日志与错误体脱敏

- **WHEN** 检查工具事件、访问日志、恢复内容与错误响应
- **THEN** 其中不存在 prompt 正文、arguments 原文、工具结果文本或 Authorization/Bearer/APIKey 模式，含凭据的错误 detail 经 redactText 替换为 [REDACTED]

#### Scenario: 不新增契约指标名

- **WHEN** 抓取 adapter 的 /metrics 端点并核对 shared/contracts METRIC_CATALOG
- **THEN** 输出只含已登记指标名与既有标签，不存在绕过 metricNameSchema 的工具指标；工具轮流量可经既有 jupiter_model_requests_total 的 caller_id/model 标签统计

### Requirement: 探针未过门时的能力声明

阶段 0 协议探针给出 no-go 结论，或用户未明确批准开启前，部署 MUST NOT 默认启用模拟。`GET /v1/models` 的每个 model 对象 SHALL 追加 `capabilities.tool_calling` 字段：模拟对该 caller 可用时为 `simulated`，否则为 `unsupported`；聊天响应 SHALL 携带 `x-jupiter-tool-calling` 模式头。unsupported 态下携带 tools 的请求 SHALL 维持 HTTP 400 或 ea59a52 丢弃路径，400 消息 SHALL 包含声明本 adapter 不支持工具调用的稳定英文短语；该字段为追加字段，MUST NOT 改变既有模型对象的字段与类型。

#### Scenario: 关闭态的模型能力声明

- **WHEN** 探针 no-go 或模拟开关关闭时，已鉴权 caller 请求 GET /v1/models
- **THEN** 每个模型条目包含 `capabilities.tool_calling:"unsupported"`，且 id、object、created、owned_by 四个既有字段的类型与顺序保持不变

#### Scenario: 关闭态聊天响应不出现调用帧

- **WHEN** 同一 caller 请求 /v1/chat/completions，即使上游文本疑似包含工具块标记
- **THEN** 响应头含 `x-jupiter-tool-calling:"disabled"`，响应不解析也不下发任何 OpenAI tool_calls 帧，标记文本按普通对话内容处理

#### Scenario: 关闭态带工具请求的明确错误

- **WHEN** 关闭态且 ADAPTER_DROP_UNSUPPORTED_PARAMS 为 false 时请求携带 tools
- **THEN** 返回 HTTP 400，错误 message 包含稳定短语 `tool calling is not supported by this adapter` 与丢弃开关处置提示，且不发起上游查询

#### Scenario: 过门后的模拟能力声明

- **WHEN** 探针给出 go 结论、用户批准且 caller 命中灰度后请求 GET /v1/models
- **THEN** 字段值为 `simulated`，README 与字段语义明确这是提示词文本模拟而非 GE 原生函数调用，不承诺原生函数调用的可靠性或服务端工具执行
