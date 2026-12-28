## Purpose

让坐席平台安全地服务多个 New API 实例。每个实例作为独立接入方，通过 APIKey、模型授权、来源限制与速率限制接入，平台能够单独轮换、停用和审计其访问。

## ADDED Requirements

### Requirement: 接入方独立登记

系统 SHALL 为每个 New API 实例提供唯一的 `caller_id`。接入方记录 MUST 包含名称、负责人、状态、RPM 上限、并发回合上限、可选来源网段和创建时间。`caller_id` MUST 唯一且创建后不可修改。

系统 MUST NOT 把 `caller_id` 映射为员工身份，也 MUST NOT 要求保存员工邮箱或 New API 员工令牌。

#### Scenario: 登记新实例

- **WHEN** 管理员提交未使用的 `caller_id`、名称、负责人与限额
- **THEN** 系统创建启用状态的接入方，并返回完整配置与创建时间

#### Scenario: caller_id 重复

- **WHEN** 管理员使用已存在的 `caller_id` 创建接入方
- **THEN** 系统拒绝创建并返回 409，原记录不被修改

#### Scenario: 停用接入方

- **WHEN** 管理员停用一个接入方
- **THEN** 该接入方的所有新请求在鉴权阶段被拒绝，已有流式请求按自身生命周期结束，其他接入方不受影响

### Requirement: APIKey 生命周期

系统 SHALL 支持为每个接入方创建一把或多把 APIKey。APIKey MUST 使用高熵随机数生成，数据库 MUST 只保存可用于查找的非密前缀和密钥哈希，MUST NOT 保存或再次返回明文。

明文 APIKey MUST 只在创建或轮换成功时展示一次。每把 key MUST 有独立 key 标识、状态、创建时间、最近使用时间和可选过期时间。

系统 SHALL 支持同一接入方短期保留两把有效 key，用于不停服轮换。系统 SHALL 支持立即吊销指定 key。

#### Scenario: 创建 APIKey

- **WHEN** 管理员为启用状态的接入方创建 key
- **THEN** 系统返回一次明文 key、key 标识和前缀，之后管理 API 只返回前缀、状态与时间信息

#### Scenario: 双 key 轮换

- **WHEN** 管理员为已有有效 key 的接入方创建第二把 key，随后把 New API 渠道切换到新 key 并吊销旧 key
- **THEN** 两把 key 在切换期间都可通过鉴权，旧 key 吊销后立即失效，新 key 继续可用且服务不需要重启

#### Scenario: 吊销泄露的 key

- **WHEN** 管理员吊销指定 key
- **THEN** 使用该 key 的新请求返回 401，同一接入方的其他有效 key 不受影响

#### Scenario: 过期 key

- **WHEN** 请求使用的 key 已超过过期时间
- **THEN** 系统拒绝该请求并返回 401，不进入模型授权与坐席调度

### Requirement: Bearer 鉴权与错误响应

除健康检查外，所有进入坐席上游的模型请求 MUST 校验 `Authorization: Bearer <APIKey>`。缺失、格式错误、未知、已吊销或过期的 key MUST 返回 401。接入方被停用 MUST 返回 403。

错误响应 MUST 使用 OpenAI 兼容的 `error` 对象，包含稳定错误码、可读消息与请求关联 ID。鉴权失败响应 MUST NOT 区分「key 不存在」和「key 哈希不匹配」等可用于枚举密钥的细节，MUST NOT 在响应或日志中记录完整 key。

#### Scenario: 缺少凭证

- **WHEN** 调用方未携带 Authorization 头访问模型接口
- **THEN** 系统返回 401 和错误码 `caller_api_key_required`，不调用下游坐席组件

#### Scenario: 无效凭证

- **WHEN** 调用方携带未知或已吊销的 APIKey
- **THEN** 系统返回 401 和错误码 `caller_api_key_invalid`

#### Scenario: 停用接入方的有效 key

- **WHEN** 接入方已停用，但其 key 尚未吊销且未过期
- **THEN** 系统返回 403 和错误码 `caller_disabled`

### Requirement: 模型与通道授权

系统 SHALL 按接入方配置允许的模型。授权规则 MUST 支持精确模型名和以 `*` 结尾的模型族前缀。未明确授权的模型 MUST 返回 403 和错误码 `model_not_allowed`。

授权检查 MUST 在选择坐席和消耗上游额度之前完成。不同通道的模型 SHOULD 使用统一模型名检查，不依赖调用方声明通道。

#### Scenario: 允许的模型

- **WHEN** 接入方拥有 `agy-gemini-*` 授权并请求 `agy-gemini-4-carbon`
- **THEN** 请求通过模型授权，进入限流检查

#### Scenario: 未授权的模型

- **WHEN** 只授权 `ge-assistant-*` 的接入方请求 `agy-gemini-4-carbon`
- **THEN** 系统返回 403 `model_not_allowed`，不选择坐席，也不产生上游模型调用

#### Scenario: 查询可用模型

- **WHEN** 已通过鉴权的接入方请求模型列表
- **THEN** 系统只返回该接入方被授权的模型，不返回其他接入方的授权信息
- **THEN** 响应为 OpenAI 兼容形状（`object=list`、`data[].id` 为模型名），并保留 `models` 数组字段供旧调用方过渡

### Requirement: 来源网络限制

系统 SHALL 支持为接入方配置可选的来源 IP 或 CIDR 白名单。未配置时表示不限制来源。

只有请求来自可信代理时，系统才 MAY 使用转发头中的客户端地址；直接连接的对端地址 MUST 作为来源地址，防止调用方伪造 `X-Forwarded-For` 绕过白名单。

#### Scenario: 来源在白名单内

- **WHEN** 接入方配置了 `10.20.0.0/16`，请求来源属于该网段
- **THEN** 请求通过网络限制检查

#### Scenario: 来源不在白名单内

- **WHEN** 接入方配置了来源网段，而请求来源不属于任何允许网段
- **THEN** 系统返回 403 `source_ip_not_allowed`，不进入坐席选择

#### Scenario: 伪造转发头

- **WHEN** 直连调用方发送伪造的 `X-Forwarded-For`，且服务未把该对端视为可信代理
- **THEN** 系统忽略该头并按真实对端地址判断

### Requirement: 每分钟请求数限制

系统 SHALL 对每个启用接入方执行 RPM 限制。计数 MUST 跨服务副本共享，不能只保存在单个进程内存中。

超过 RPM 的新请求 MUST 返回 429 和错误码 `caller_rpm_limit_exceeded`，并携带秒级 `Retry-After`。被拒绝的请求 MUST NOT 进入坐席选择。

#### Scenario: 未超过 RPM

- **WHEN** 接入方当前窗口请求数低于其 RPM 上限
- **THEN** 请求通过限流检查

#### Scenario: 超过 RPM

- **WHEN** 接入方在一分钟内的请求数达到上限后继续发起请求
- **THEN** 系统返回 429 `caller_rpm_limit_exceeded` 和正整数 `Retry-After`

### Requirement: 并发回合限制

系统 SHALL 按接入方限制同时进行的模型回合数。并发占用 MUST 在请求通过准入时建立，并在响应结束、客户端断开、请求失败或取消时释放。

超过并发上限的新请求 MUST 返回 429 和错误码 `caller_concurrency_limit_exceeded`，并携带 `Retry-After`。限制 MUST 跨服务副本生效。

#### Scenario: 并发名额释放

- **WHEN** 一个已准入回合完成或客户端断开
- **THEN** 系统释放对应并发名额，后续请求可以使用该名额

#### Scenario: 超过并发上限

- **WHEN** 接入方的在途回合数达到上限，且另一个请求尝试准入
- **THEN** 系统返回 429 `caller_concurrency_limit_exceeded`，不选择新坐席

#### Scenario: 服务实例崩溃后的租约恢复

- **WHEN** 持有并发租约的服务实例异常退出，未能主动释放
- **THEN** 租约在预定的心跳超时或 TTL 到期后自动失效，不会永久占用接入方配额

### Requirement: 请求关联与审计维度

系统 SHALL 为每个进入服务的逻辑请求生成或接受一个符合长度与字符约束的关联 ID，并在响应头 `X-Oneapi-Request-Id` 中返回同一个值。

接入方相关日志、指标和后续坐席尝试记录 MUST 带 `caller_id` 与关联 ID。系统 MUST NOT 把不同 New API 实例的同名会话视为同一租户。

#### Scenario: 生成关联 ID

- **WHEN** 请求未携带可用的关联 ID
- **THEN** 系统生成唯一 ID，写入请求上下文，并在 `X-Oneapi-Request-Id` 响应头返回

#### Scenario: 拒绝请求也带关联 ID

- **WHEN** 请求因鉴权、授权或限流被拒绝
- **THEN** 错误响应与日志仍包含本次关联 ID，便于调用方排障

#### Scenario: 多实例隔离

- **WHEN** 两个 `caller_id` 的请求具有相同的会话内容或会话标识
- **THEN** 后续会话粘滞命名空间按 `caller_id` 隔离，不共享绑定

### Requirement: 准入基础设施故障

当共享限流存储或持久化鉴权存储不可用，导致系统无法确认 key、RPM 或并发余量时，系统 MUST 对新模型请求 fail closed，返回 503 `admission_store_unavailable` 并携带 `Retry-After`。

系统 MUST NOT 在无法执行限额时默默放行新请求。

#### Scenario: Redis 不可用

- **WHEN** 限流存储在准入期间不可达
- **THEN** 系统返回 503 `admission_store_unavailable`，不选择坐席，并记录不含密钥的错误日志

#### Scenario: PostgreSQL 不可用

- **WHEN** 系统无法读取接入方或 key 的鉴权数据
- **THEN** 系统拒绝新模型请求并返回 503，而不是使用过期缓存绕过停用状态
