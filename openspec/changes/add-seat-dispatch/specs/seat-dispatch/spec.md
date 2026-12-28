# Spec Delta

## Purpose

定义通道二推理分发的外部行为契约：seat-router 在准入链之后把 `/v1/chat/completions` 派发为真实坐席回合（经 seat-agent 到 agy 执行），并把上游内容以 OpenAI 兼容形态回传调用方；同时约束拒绝、失败、取消与服务间认证的回程语义。

## ADDED Requirements

### Requirement: 推理路由真实分发与内容回程

seat-router `/v1/chat/completions` SHALL 在请求通过完整准入链后按调度派发真实坐席回合，并把上游模型内容回传调用方；MUST NOT 返回占位错误或伪造的模型成功响应。非流式请求 MUST 以 JSON 返回完整回合结果；流式请求 MUST 按 SSE 按序透传上游分片直至回合结束。响应 MUST 携带请求关联标识（`X-Request-Id` 响应头），供 New API 写入 `upstream_request_id`。

#### Scenario: 非流式回合成功

- **WHEN** 调用方以非流式请求进入准入链，且身份池存在可用身份
- **THEN** seat-router 向 seat-agent 派发一回合并返回上游真实内容，HTTP 200，响应头含 `X-Request-Id`

#### Scenario: 流式回合按序透传

- **WHEN** 调用方以 `stream: true` 请求且派发成功
- **THEN** seat-router 以 `text/event-stream` 回程，分片顺序与上游一致，结束事件后连接关闭

#### Scenario: 未接线的推理入口维持占位

- **WHEN** 请求进入 `/v1/responses` 或 `/v1/messages`
- **THEN** 行为不变：通过准入链后返回 501 `model_dispatch_not_implemented`

### Requirement: 无可用身份的拒绝

候选过滤后无候选身份、或全部候选占用失败时，seat-router SHALL 返回 503 与 `model_dispatch_unavailable` 错误码并携带 Retry-After（建议值为全池最早冷却截止的剩余秒数），MUST NOT 向 seat-agent 发起任何调用；并发租约 MUST 随响应释放。错误码 MUST 进入平台统一错误注册表（@jupiter/admission），MUST NOT 使用 platform-contracts 的 draft 码做 HTTP 映射，MUST NOT 私自定义注册表外新码。

#### Scenario: 池内无候选身份

- **WHEN** 身份池为空或全部身份被过滤（冻结、冷却、模型不匹配、Pod 不健康、熔断）
- **THEN** 返回 503 `model_dispatch_unavailable` 与 Retry-After 头，调度事件记录 `dispatch_unavailable`，不产生 agent 调用

#### Scenario: 候选并发全部占满

- **WHEN** 候选身份存在但并发槽位全部占用失败
- **THEN** 同样返回 503 `model_dispatch_unavailable`，粘滞绑定（如有）保留不删除

### Requirement: 上游失败的分类回程

seat-agent 或 agy-shell 侧失败（上游错误、超时、不可达）时，seat-router SHALL 按已实现的错误分类器映射为明确的错误码与 HTTP 状态回程，错误体 MUST 携带关联标识；retryable 语义 MUST 保留在错误结构中。上游失败 MUST NOT 改写粘滞绑定指向（上游错误不换号），也 MUST NOT 被包装为成功响应。

#### Scenario: agy-shell 上游 5xx 回程

- **WHEN** seat-agent 透传 agy-shell 的 5xx 失败
- **THEN** seat-router 返回对应 5xx 与结构化错误码，错误体含 request 关联标识，粘滞绑定不变

#### Scenario: 回合超时

- **WHEN** 派发等待超过回合上限，seat-agent 侧回合以 timeout 结束
- **THEN** seat-router 回程超时错误码，该次占用与租约释放，调度事件记录失败分类

### Requirement: 客户端取消的传播

调用方在回合进行中断开连接时，seat-router SHALL 经取消信号把取消传播到 seat-agent 并终止上游 agy 回合；占用、并发租约与在途登记 MUST 全部释放；粘滞绑定 MUST NOT 因取消而改写。

#### Scenario: 流式回合中客户端断开

- **WHEN** SSE 回程进行中调用方断开连接
- **THEN** seat-agent 收到取消并终止该回合，seat-router 释放占用与租约，粘滞指向保持原值

#### Scenario: 派发前取消

- **WHEN** 请求在进入派发前已 abort
- **THEN** 不选身份、不占用、不记派发事件，直接以取消结束

### Requirement: seat-agent 调用的服务间认证

seat-router 对 seat-agent 的全部调用 SHALL 携带 Bearer 服务令牌；令牌 MUST 经 k8s Secret 注入配置，MUST NOT 以明文进入仓库或日志。seat-agent 返回 401 时，seat-router SHALL 将其分类为不可重试的上游认证错误并如实回程，MUST NOT 降级为占位或伪造响应。

#### Scenario: 服务令牌配置错误

- **WHEN** seat-router 持有的令牌与 seat-agent 不一致，调用被 401 拒绝
- **THEN** seat-router 回程明确的上游认证错误码与 5xx 状态，日志含 correlation_id 且不含令牌明文

### Requirement: 准入与租约语义保持

接入真实分发后，seat-router 的准入链行为 SHALL 与既有冻结语义一致：caller 鉴权失败 401、模型未授权 403、限流 429 携带 `Retry-After`。并发租约 SHALL 在回合终态（成功、失败、取消、超时）全部释放，不因接线改动引入泄漏。

#### Scenario: 通道二请求的准入行为不变

- **WHEN** 未授权模型或超限请求进入 `/v1/chat/completions`
- **THEN** 响应与既有准入语义逐字段一致（403/429+`Retry-After`），不进入派发

#### Scenario: 回合终态释放租约

- **WHEN** 一回合以任意终态结束
- **THEN** 该 caller 的并发占用计数回落，后续请求可立即获得租约
