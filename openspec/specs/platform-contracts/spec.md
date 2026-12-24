## Purpose

为并行开发的各生产服务与管理控制台提供跨服务契约的单一来源：错误码、台账事件、关联 ID、指标命名、会话缓存键与坐席身份状态、管理 API 契约。契约条目可追溯到已定稿设计或已实现代码，未冻结前不放开并行实现。

## Requirements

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

### Requirement: 台账 API 契约

contracts SHALL 提供 seat-ledger 台账查询 API 的 OpenAPI 文档，覆盖 attempts 列表与详情、aggregate 两类查询、snapshots 查询与创建、reconciliation 查询、对账触发 run 与 newapi-import 导入共 8 条路径 9 个操作。每个操作 MUST 声明路径参数、查询参数、POST 请求体（如适用）、成功响应结构与错误响应；列表响应 MUST 覆盖 items、total、page、page_size 字段。文档 MUST 以机器可读扩展标注各操作允许的管理角色（`x-allowed-roles`），MUST 记录 6 个局部错误码及其 HTTP 状态，并 MUST 通过对实际路由守卫与错误码实现的一致性校验。contracts MUST NOT 为产出或校验该文档修改 `services/` 与 `web/` 下任何文件。

#### Scenario: 路由一致性双向比对

- **WHEN** 对比 OpenAPI 路径×方法清单与 seat-ledger 注册的 `/ledger/v1/*` 路由
- **THEN** 两者集合完全一致，无未文档化或已下线的路由

#### Scenario: 完整请求与响应字段

- **WHEN** 控制台或未来 Go 消费方只读取 ledger-api.yaml 接入一个列表操作
- **THEN** 能从文档确定全部查询参数、分页字段、items 行字段与错误响应，无需再读取 seat-ledger 的 SQL projection 或路由实现

#### Scenario: 管理角色语义一致

- **WHEN** 对比文档的 `x-allowed-roles` 与路由实际守卫
- **THEN** POST snapshots、POST reconciliation run、POST reconciliation newapi-import 均为 `[admin]`；全部 GET 操作为 `[admin, ops]`；ops 访问 admin 专属操作的错误响应为 403 `admin_role_denied`

#### Scenario: 局部错误码一致

- **WHEN** 对比文档声明的台账局部错误码与 `seat-ledger/src/errors.ts`
- **THEN** `admin_auth_required`、`admin_role_denied`、`invalid_page_size`、`invalid_parameter`、`not_found`、`internal_error` 六个码及其 HTTP 状态完全一致

### Requirement: 语言中立契约工件

contracts SHALL 为台账事件（channel1 与 channel2）、错误码条目、身份状态枚举、会话缓存键分量与指标定义提供 JSON Schema 工件，并提交到仓库。contracts SHALL 同时提供实际错误码目录与指标目录的 JSON 数据工件，内容包含完整条目而非仅条目结构。所有 JSON Schema 与目录数据 MUST 从 TypeScript 侧唯一手工正本生成；漂移检查 MUST 保证提交工件与正本同步。工件 MUST 可被不具备 TypeScript 工具链的消费方直接读取和使用。

#### Scenario: 结构与目录数据漂移检查

- **WHEN** 修改任一 Zod schema、错误码目录或指标目录后未重新生成工件
- **THEN** 漂移检查测试失败，指出失步的 schema 或数据文件

#### Scenario: 非 TypeScript 消费方可用

- **WHEN** 消费方不依赖 TypeScript 工具链，直接读取 JSON Schema 与目录数据
- **THEN** 可独立完成数据校验、错误码可用性判断与指标名查询，不需要执行 contracts 包的构建

### Requirement: 黄金测试向量

contracts SHALL 提供黄金测试向量夹具，每个向量 MUST 声明类别（`schema` 或 `policy`）、目标契约、输入与预期判定。`schema` 类向量 MUST 同时被 TypeScript 运行时正本与 JSON Schema 工件消费，同一向量在两侧 MUST 得出一致判定。`policy` 类向量 MUST 使用生成的错误码目录或缓存键规则数据判定，并与预期结果一致；它们不要求通过 JSON Schema 表达。

向量集 MUST 覆盖：channel1/channel2 合法事件、未知字段与禁存字段拒收、缺必填字段、非法 ISO 时间、draft 错误码不可用、可用码与未登记码判定、缓存键分量合法与非法样例、身份状态七态枚举封闭。缓存键构造/解析往返可作为 `policy` 类向量。向量夹具 MUST 可被未来 Go 测试直接读取。

#### Scenario: schema 类双消费同判

- **WHEN** 所有 `schema` 类向量逐一喂给 Zod 正本与 ajv 校验器
- **THEN** 每个向量在两侧的接受/拒收判定完全一致，包括 ISO `date-time` 格式校验

#### Scenario: 禁存字段与未知字段拒收

- **WHEN** 通道事件携带 `employee_email`、`prompt_text`、`new_api_token`、`employee_amount` 或其他未知字段
- **THEN** Zod 与 JSON Schema 两侧均拒收；该向量只验证 contracts 的 strict 结构边界，不声称覆盖 agy-shell 的 usageSource 防双计或 raw 日志剥离逻辑

#### Scenario: draft 错误码不可用

- **WHEN** `policy` 类向量引用标记为 draft 的错误码走可用性校验
- **THEN** 判定为不可用；可用码与未登记码的向量也分别得到接受与拒绝结果

#### Scenario: 缓存键往返

- **WHEN** `policy` 类向量给定合法 caller_id 与 session digest 构造粘性键
- **THEN** 构造结果符合既定格式，解析结果还原输入；非法分量样例被拒绝
