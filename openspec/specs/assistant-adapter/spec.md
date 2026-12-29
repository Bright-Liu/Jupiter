# assistant-adapter Specification

## Purpose

把 GE streamAssist v1 协议转换为 New API 可接入的 OpenAI 兼容接口，提供稳定会话键、可靠的流式错误处理、查询计量与统一入站准入，并把身份选择抽象为可替换端口。

## Requirements

### Requirement: OpenAI 兼容对话接口

assistant-adapter SHALL 提供 `/v1/chat/completions`，支持流式与非流式响应，并按已授权模型提供 `/v1/models`。请求 MUST 经接入方 APIKey、模型授权、来源 IP、RPM 与并发准入后才能进入上游处理。

#### Scenario: New API 发起流式请求

- **WHEN** New API 使用有效 caller key 请求已授权模型的流式对话
- **THEN** 服务返回 OpenAI 兼容的 SSE 分片，并在结束时携带统一关联响应头

#### Scenario: 未授权模型

- **WHEN** caller 请求未授权模型
- **THEN** 服务在调用上游前返回 403 `model_not_allowed`，且不产生 Google 查询

#### Scenario: 不支持的请求参数

- **WHEN** 工具模拟关闭（`ADAPTER_TOOL_SIMULATION_ENABLED` 缺省 false 或 caller 未命中灰度名单）时请求携带 `tools`、`tool_choice`、`functions` 或 `response_format`
- **THEN** 服务在调用上游前返回 400，错误消息点名该参数，且不产生 Google 查询

#### Scenario: 丢弃模式

- **WHEN** 工具模拟关闭且部署方设置 `ADAPTER_DROP_UNSUPPORTED_PARAMS=true`，请求携带上述任一参数
- **THEN** 服务丢弃这些参数并照常处理，响应头 `x-jupiter-dropped-params` 与访问日志列出被丢弃的参数名；服务不因此获得函数调用能力

#### Scenario: 模拟开启时 tools 走工具语义

- **WHEN** 工具模拟开启且 caller 命中灰度名单，请求携带 `tools` 与 `tool_choice`（仅 `type:"function"` 工具）
- **THEN** 「tools 出现即 400」不再适用，两者改走 channel1-tool-calling 的工具语义（见其 capability spec）；`functions`/`response_format` 维持原拒绝或丢弃行为

### Requirement: streamAssist v1 协议

上游请求 MUST 使用 v1 `streamAssist` 与 `query.text`，不得依赖 v1alpha 专属跳过字段。每个上游请求 MUST 携带有效 Bearer 令牌与 `X-Goog-User-Project`。

#### Scenario: 最小文本查询

- **WHEN** 协议层把一条用户文本转换为上游请求
- **THEN** 请求体包含 `query.text`，不包含 `input` 或 `assistSkippingMode`，并带正确项目头

#### Scenario: 非流式与异常 JSON

- **WHEN** 上游返回非流式 JSON、空响应或格式异常的 JSON/HTML 错误页
- **THEN** 服务解析出可识别结果或映射为明确的上游错误，不向客户端泄露堆栈、令牌或项目凭据

### Requirement: 稳定会话键

系统 SHALL 按优先级生成会话键：显式稳定会话标识；否则使用系统提示与首条用户消息的规范化摘要。会话键 MUST 加 caller/租户维度，并且不得因消息数组冗余字段或非关键顺序变化而改变。

#### Scenario: 冗余字段变化

- **WHEN** 同一会话的易变元数据或冗余字段发生变化，系统提示与首条用户消息不变且无显式会话标识
- **THEN** 生成的会话键保持一致

#### Scenario: 不同接入方隔离

- **WHEN** 两个 caller 使用相同的提示词与首条消息
- **THEN** 会话键不同，不能复用彼此的身份绑定

### Requirement: 身份选择端口

系统 SHALL 通过 IdentitySelector 端口获取与释放身份。本 change MUST 提供单身份实现与测试 fake；日池轮换、daily_cap 与跨通道均衡由后续调度实现注入。

#### Scenario: 单身份部署

- **WHEN** 配置一个有效身份并处理新会话
- **THEN** selector 返回该身份，请求结束后正确释放，不进行未实现的池化选择

#### Scenario: 无可用身份

- **WHEN** selector 无法提供身份
- **THEN** 服务返回明确的不可用错误与可重试语义，不伪造上游成功响应

### Requirement: 断流、取消与有限重试

尚未输出内容时 MAY 按配置进行有限重试，每次重试 MUST 使用新的 attempt_id。已开始输出后 MUST NOT 换身份重放；客户端断开或请求取消 MUST 取消上游并释放身份与并发租约。

#### Scenario: 输出开始后断流

- **WHEN** 已向客户端发送内容后上游中断
- **THEN** 已生成内容保留，响应以可重试错误结束，且不发生第二身份重放

#### Scenario: 客户端取消

- **WHEN** 客户端断开连接
- **THEN** 上游请求被取消，attempt 结束，身份与并发租约释放

### Requirement: 查询计量与日志安全

每次上游查询 MUST 生成通道一台账事件，query_count 为 1，并包含 caller、身份、模型、关联 ID、结果与耗时。系统 MUST NOT 伪造 token 用量，也 MUST NOT 记录提示词正文、完整 caller key、New API 员工令牌或上游 Bearer 令牌。

#### Scenario: 成功查询入账

- **WHEN** 一次上游查询成功结束
- **THEN** 台账事件 query_count=1，token 字段标记不适用，关联 ID 与 attempt_id 完整

#### Scenario: 敏感信息脱敏

- **WHEN** 上游返回含凭据的错误或请求日志被记录
- **THEN** 日志与错误响应不包含 Authorization、Bearer 令牌、完整 APIKey 或提示词正文

### Requirement: 健康与运行指标

系统 SHALL 提供存活、就绪与指标端点。就绪检查 MUST 验证其必需依赖；上游 Google 短时不可达是否影响就绪按部署配置区分，不得因单个身份配额耗尽把整个进程标记为死亡。

#### Scenario: 进程存活但依赖故障

- **WHEN** 共享 Redis 或 PostgreSQL 不可用
- **THEN** live 为 200、ready 为 503，入站请求 fail closed

#### Scenario: 单身份配额耗尽

- **WHEN** 当前身份返回配额类 429
- **THEN** 进程仍存活，指标按身份与错误分类记录，是否换身份由 selector/调度策略决定
