## ADDED Requirements

### Requirement: 台账 API 契约

contracts SHALL 提供 seat-ledger 台账查询 API 的 OpenAPI 文档，覆盖 8 条路径共 9 个操作：attempts 列表与详情、aggregate 两类查询、snapshots 查询与创建、reconciliation 查询、对账触发 run 与 newapi-import 导入。每个操作 MUST 声明路径参数、查询参数、POST 请求体（如适用）、成功响应结构与错误响应；列表响应 MUST 覆盖 items、total、page、page_size 字段。文档 MUST 以机器可读扩展标注各操作允许的管理角色（`x-allowed-roles`），并与 seat-ledger 实际路由守卫一致。文档 MUST 记录 seat-ledger 的 6 个局部错误码及其 HTTP 状态。

文档 MUST 通过一致性校验：路由集合双向比对，无未文档化路由、无已下线路由；角色扩展与路由实际守卫一致；局部错误码与 `seat-ledger/src/errors.ts` 的联合类型及状态映射一致。contracts MUST NOT 为产出或校验该文档修改 `services/` 与 `web/` 下任何文件。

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
