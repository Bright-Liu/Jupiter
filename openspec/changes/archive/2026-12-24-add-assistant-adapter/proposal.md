## Why

通道一接的是 GE Discovery Engine `streamAssist`，没有本地 agy 进程。POC 01 与 E5 已验证 v1 请求形态和多项协议缺陷，但生产终态要求独立的 `assistant-adapter` 服务：对 New API 暴露 OpenAI 兼容接口，复用接入方鉴权与限流，并把每次查询写入坐席台账。

本 change 先交付协议翻译、上游调用、会话键与凭证执行层；身份选择通过端口接口接入，初始只提供单身份实现，不提前实现完整日池调度。

## What Changes

- 新增 `services/assistant-adapter/`，独立重写，不携带 WorkBuddy 进程形态；协议实现参考 POC 01 与 workbuddy 四缺陷修复。
- 使用 v1 `streamAssist`：请求体使用 `query.text`，不依赖 v1alpha 的 `assistSkippingMode` 等字段；保留对异常与非流式 JSON 的容错。
- 对 New API 提供 `/v1/chat/completions` 与 `/v1/models`，支持流式、非流式、取消与断流处理。
- 实现稳定会话键：优先会话标识，缺失时使用系统提示与首条用户消息摘要，并加 caller/租户维度，避免对消息顺序与冗余字段过敏。
- 实现用户级 OAuth/ADC 凭证提供接口、`X-Goog-User-Project` 头与上游超时；SA 显式分证未验证前不默认使用服务账号。
- 复用 seat-router 的鉴权、模型授权、IP、RPM、并发与关联 ID 能力；在共享抽取完成前，协议核心可独立开发，集成任务标依赖 foundation 准入链。
- 定义 `IdentitySelector` 端口与单身份实现；日池轮换、`daily_cap`、跨通道均衡出票由 add-seat-pool-scheduling 提供。
- 发出通道一台账事件（按查询次数，不伪造 token）与指标，并接入控制台通道与模型页。

不在本 change 内：

- 日池状态机、`daily_cap` 策略、储备队列与跨通道均衡出票（归 scheduling）。
- 员工额度、计费与 New API 渠道管理。
- 生图、视频、Deep Research 等功能账端点；是否纳入待 E8 结论后另立切片。
- 服务账号显式分证方案；多席位环境验证前维持持证用户身份池。

## Capabilities

### New Capabilities

- `assistant-adapter`: streamAssist 协议翻译、稳定会话与身份选择端口、上游凭证和请求头、流式健壮性、查询计量、入站准入复用与运行指标。

### Modified Capabilities

无。

## Impact

- 新增 `services/assistant-adapter/`。协议核心可与其他 Wave 1 change 并行；准入集成需要 add-platform-foundation 的 Task 5–8 完成，并会把 seat-router 的 auth/admission/correlation 抽为共享 workspace 包，该串行点在 tasks 中显式标注。
- 依赖 contracts 的错误码、关联 ID、通道一台账事件与指标命名。
- 真实 Google 调用消耗 Assistant 查询额度；自动化测试使用录制夹具或 fake upstream，实弹验收单列并记录消耗，不把 mock 当 E2/E8 结论。
