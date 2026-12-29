## Purpose

把已归档 assistant-adapter 主 spec 中「不支持的请求参数/丢弃模式」场景按本 change 的开关语义收窄：模拟关闭时 `tools` 等参数维持出现即 400/丢弃的既有行为；模拟开启时 `tools`/`tool_choice` 改走 channel1-tool-calling capability 的工具语义。本 delta 只改场景限定，不改变准入、计量与其余承诺。

## MODIFIED Requirements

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
