## Purpose

为并行开发的各生产服务与管理控制台提供跨服务契约的单一来源：错误码、台账事件、关联 ID、指标命名、会话缓存键与坐席身份状态、管理 API 契约。契约条目可追溯到已定稿设计或已实现代码，未冻结前不放开并行实现。

## ADDED Requirements

### Requirement: 共享契约包

系统 SHALL 在 `shared/contracts/` 提供跨服务共享的 Zod schema 与派生类型。该包 MUST 独立通过类型检查与测试，MUST NOT 依赖 `services/` 或 `web/` 下任何代码。仓库根 MUST 通过 npm workspaces 使各包可声明该依赖；现有服务接入 workspaces MUST 在其各自的 change 内完成，本能力 MUST NOT 修改 `services/` 下任何文件。

#### Scenario: 独立编译

- **WHEN** 在 `shared/contracts/` 执行类型检查与测试
- **THEN** 全部通过，且该包依赖列表不包含 `services/` 或 `web/` 下任何包

#### Scenario: 消费方接入

- **WHEN** 任一包在其自身 change 内把 contracts 加入 workspaces 依赖
- **THEN** 无需发布到 registry 即可导入类型并在运行时使用 Zod 校验

#### Scenario: 来源可追溯

- **WHEN** 查看任一契约条目文件
- **THEN** 文件头部标注其来源（设计篇章节或已实现代码位置）

### Requirement: 错误码目录

contracts SHALL 提供错误码目录，每个错误码包含 HTTP 状态、重试语义与所属通道。目录 MUST 与 seat-router 已实现的错误响应保持一致，包括 401、403、429、503 及既有错误码（如 `model_not_allowed`、`caller_rpm_limit_exceeded`）。429 错误 MUST 声明 `Retry-After` 语义。尚未落地的通道错误码 MUST 标记为 draft，MUST NOT 被服务实现使用。

#### Scenario: 与已实现错误对齐

- **WHEN** 一致性校验测试对比 contracts 错误码目录与 seat-router 错误实现
- **THEN** 两处的错误码集合与 HTTP 状态映射完全一致

#### Scenario: draft 错误码不可用

- **WHEN** 任一服务尝试使用标记为 draft 的错误码
- **THEN** 该码不在可用错误码集合内，一致性校验失败

### Requirement: 台账事件 schema

contracts SHALL 定义台账事件的字段结构，覆盖关联、坐席、结果、用量、时间五个字段组。用量字段 MUST 包含 prompt、candidates、thoughts、cached、total 与 quotatype。schema MUST 拒绝包含员工邮箱、New API 原始令牌、提示词正文或员工计费金额字段的事件。

#### Scenario: 通道一事件形态

- **WHEN** 构造通道一（Assistant 查询池）的台账事件
- **THEN** 事件不含 token 用量数值，以一次查询计数与结果状态表达用量

#### Scenario: 禁存字段校验

- **WHEN** 事件对象携带员工邮箱或提示词正文字段
- **THEN** Zod schema 校验拒绝该对象

### Requirement: 关联 ID 约定

contracts SHALL 定义请求关联标识：`correlation_id`（平台内请求关联，经 `X-Request-Id` 请求头采纳、`X-Oneapi-Request-Id` 响应头返回）、`attempt_id`（单次上游尝试标识，每次换号另记）与 New API 请求标识（能取得时记录）。语义 MUST 与 add-platform-foundation 的关联 ID 实现一致。

#### Scenario: New API 关联回读

- **WHEN** New API 把上游响应头写入 `logs.upstream_request_id`
- **THEN** 其值等于平台返回的 `X-Oneapi-Request-Id`，即 correlation_id

### Requirement: 指标命名约定

contracts SHALL 定义指标命名约定：统一前缀与 snake_case 命名，接入方维度指标 MUST 携带 `caller_id` 标签，并 MUST 区分 401、403、429、503 拒绝原因。未登记的指标名 MUST 无法通过约定校验。

#### Scenario: 按接入方区分拒绝

- **WHEN** 仪表盘按约定指标名查询
- **THEN** 可按 `caller_id` 分别查看 401、403、429、503 计数

### Requirement: 会话缓存键与身份状态枚举

contracts SHALL 定义会话缓存键的组成格式（caller_id、会话标识、坐席身份标识的编码规则）与坐席身份七态枚举（储备、冷、暖空闲、忙、限速冷却、冷却中、冻结）。

#### Scenario: 缓存键往返

- **WHEN** 用合法字段构造缓存键再解析
- **THEN** 解析结果与构造输入一致；非法字段构造失败

#### Scenario: 状态枚举封闭

- **WHEN** 台账或控制台解析身份状态字段
- **THEN** 只接受七态枚举值，未知值校验失败

### Requirement: 管理 API 契约

contracts SHALL 提供 add-platform-foundation 管理 API 的 OpenAPI 文档，覆盖接入方查询、创建、修改、启停，key 创建、列表、吊销与审计查询。文档 MUST 与实际路由清单一致性校验通过。

#### Scenario: 路由一致性

- **WHEN** 对比 OpenAPI 路径清单与 seat-router 注册的管理路由
- **THEN** 两者一致，无未文档化或已下线的路由
