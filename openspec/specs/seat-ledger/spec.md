## Purpose

记录每次上游尝试与身份用量，提供坐席维度的查询、聚合和额度核对，支撑调度、容量与控制台，同时明确不承担 New API 员工计费。

## Requirements

### Requirement: 尝试台账记录

系统 SHALL 为每次上游尝试记录唯一 `attempt_id`、correlation_id、caller_id、通道、模型、池身份、Pod、槽位、ACP 或 GE 会话内部标识、结果、错误分类、是否换过身份、尝试序号、首分片与总耗时，以及合同定义的用量字段。同一 correlation_id 的尝试序号 MUST 唯一。

记录 MUST NOT 包含员工邮箱、New API 原始令牌、提示词正文或员工计费金额。

#### Scenario: 一次请求换两个身份

- **WHEN** 同一 correlation_id 先后发生两次上游尝试
- **THEN** 台账存在两条 attempt 记录，attempt_no 分别为 1 和 2，并标记发生过换身份

#### Scenario: 重复结束事件

- **WHEN** 同一 attempt_id 的结束事件重复投递
- **THEN** 系统只保留一条尝试记录，用量与结果不重复累加

#### Scenario: 禁止字段

- **WHEN** 写入事件携带提示词正文或员工邮箱
- **THEN** contracts 校验拒绝该事件，错误日志不回显字段值

### Requirement: 写入可靠性

台账客户端 SHALL 使用有界异步批量写入。模型响应已经开始后，台账故障 MUST NOT 中断已生成内容。写入失败、队列丢弃与悬挂尝试 MUST 产生指标和不含敏感内容的日志。

#### Scenario: 数据库短暂不可用

- **WHEN** 响应进行中台账数据库不可用
- **THEN** 客户端按有界队列重试或丢弃并计数，模型流不被中断，恢复后新事件可继续写入

#### Scenario: 有开始无结束

- **WHEN** 某 attempt 只有开始事件且超过结束超时
- **THEN** 系统将其计为悬挂尝试并可在查询中识别，不伪造成功结果

### Requirement: 身份用量聚合

系统 SHALL 按身份、账种、窗口与模型聚合调用次数、token 用量、成功率、429/403 次数与最后使用时间。通道一 MUST 以查询次数表达用量，不伪造 token 数值；通道二 MUST 保留六个 token 字段与 quotatype。

#### Scenario: 按近七天排序使用情况

- **WHEN** 均衡出票查询某身份近 7 天的日池与周池用量
- **THEN** 返回按账种归一化前的原始聚合值与窗口边界，供调度计算使用百分位

#### Scenario: 通道一聚合

- **WHEN** 查询通道一某身份当日用量
- **THEN** 返回查询次数与结果状态，token 字段为空或零并明确不适用

### Requirement: 台账查询 API

系统 SHALL 提供分页的尝试明细、单尝试详情、按模型聚合与按身份聚合查询，支持 caller_id、身份、模型、通道、状态、时间范围过滤。所有列表 MUST 有默认页大小与最大页大小，响应 MUST 含总数。

admin 可以查询全部数据并触发对账；ops 的权限 MUST 与 seat-router 管理 API 的角色定义一致；caller APIKey MUST NOT 访问台账 API。

#### Scenario: 请求下钻

- **WHEN** 管理员按 correlation_id 查询尝试明细并打开某条 attempt
- **THEN** 返回该次尝试的身份、结果、耗时与用量，不返回提示词或令牌

#### Scenario: 分页上限

- **WHEN** 请求 page_size 超过上限
- **THEN** 服务按上限处理或返回 400，不得执行无界查询

### Requirement: 官方额度快照与对账

系统 SHALL 保存官方 usage 快照及其 reset_time、账种和采集时间，并生成坐席额度核对报告：对比平台聚合用量与官方快照，输出差额与可能的口径差异。系统 SHALL 支持按时间窗、通道、模型与 New API 请求量做聚合核对；能取得共同请求标识时按标识关联。

对账 MUST NOT 修改员工账单或 New API 数据，也 MUST NOT 在缺少共同标识时宣称逐请求可还原。

#### Scenario: 额度差异

- **WHEN** 某身份平台累计用量与官方快照差额超过配置阈值
- **THEN** 对账报告列出身份、窗口、两侧数值与差额，状态为待人工核对

#### Scenario: 无共同请求标识

- **WHEN** 某时间窗无法取得 New API 请求标识
- **THEN** 报告只给出按时间、通道、模型聚合的请求数与成败数差异，并标注为聚合核对

### Requirement: 健康与指标

系统 SHALL 提供存活、就绪与指标端点。就绪检查 MUST 验证自身 PostgreSQL schema 可用；指标 MUST 包含写入成功、写入失败、队列丢弃、悬挂尝试、查询耗时与对账差异，并遵循 contracts 命名约定。

#### Scenario: 数据库故障

- **WHEN** 台账数据库不可达
- **THEN** live 返回 200、ready 返回 503，恢复后 ready 自动回到 200

### Requirement: 批量事件接收端点

seat-ledger SHALL 提供内部批量写入端点 `POST /ledger/v1/attempts/events`，接收 contracts 定义的批量事件信封（开始项与终态项的判别联合），并 MUST 逐条经 contracts Zod 正本校验。单批条数 MUST 受 `LEDGER_INGEST_MAX_BATCH`（缺省 200）与请求体上限约束；信封不是合法对象、`events` 缺失/为空或超限时 MUST 返回 400 `invalid_parameter` 且不写库。合法条目 MUST 在单事务内按现有 attempts 表结构写入并触发受影响分组的聚合重算。

#### Scenario: 合法批量落库

- **WHEN** 调用方携带有效写令牌 POST 一批合法的开始项与终态项到写入端点
- **THEN** 服务返回 200 与 accepted 计数，按 attempt_id 可查到对应 attempts 行，且受影响身份/窗口/模型分组的聚合被重算

#### Scenario: 空批与超批拒绝

- **WHEN** 请求信封的 events 为空数组，或条数超过 LEDGER_INGEST_MAX_BATCH
- **THEN** 服务返回 400 `invalid_parameter`，不写入任何行，错误体包含 request_id

### Requirement: 批量写入幂等与部分失败

写入端点 MUST 以 `attempt_id` 主键与 `(correlation_id, attempt_no)` 唯一约束实现重放安全：开始项冲突时跳过，终态项冲突时更新，同一批次或同一事件重复提交 MUST NOT 产生重复行或重复聚合计数。逐条校验失败的条目 MUST 进入响应 `rejected` 列表（含 index、可选 attempt_id 与不含字段值的 field_paths），同批合法条目 MUST 正常提交；仅当存储事务失败时整个请求 MUST 返回 5xx 且客户端可安全整批重试。

#### Scenario: 整批重放不重复

- **WHEN** 同一批事件因网络超时被客户端用相同载荷原样重试两次
- **THEN** 两次响应后 attempts 行数与 identity_usage 聚合计数等同于只提交一次

#### Scenario: 坏条目被隔离

- **WHEN** 一个批次中某条事件携带未知字段，其余条目均合法
- **THEN** 响应为 200，rejected 恰含该条的序号与字段路径，其余条目 accepted 并落库，服务日志不出现被拒字段的值

### Requirement: 写入端点服务间鉴权

写入端点 MUST 采用独立服务间写令牌集合 `LEDGER_WRITER_TOKENS`，由专用守卫以 SHA-256 摘要与常量时间比较校验；命中 writer 或 admin 令牌 MUST 放行，ops 令牌与 `sk-seat-` 开头的 caller key MUST 返回 403 `admin_role_denied`，缺失或未知令牌 MUST 返回 401 `admin_auth_required`。令牌 MUST NOT 出现在响应体、错误消息或访问日志中，写入端点 MUST NOT 接受控制台 caller APIKey 作为写入凭证。

#### Scenario: 越权角色被拒绝

- **WHEN** 调用方以 ops 令牌或 `sk-seat-` caller key 请求写入端点
- **THEN** 返回 403 `admin_role_denied`，且不写入任何事件

#### Scenario: 无令牌与令牌保密

- **WHEN** 请求不携带 Authorization 头，或携带未知令牌
- **THEN** 返回 401 `admin_auth_required`，响应体与服务端日志均不包含任何令牌明文

### Requirement: 生产客户端优雅关闭与坏记录隔离

`shared/ledger-client` 的正式 HTTP 生产客户端 SHALL 以有界队列、指数退避与批量上报工作。`close()` MUST 停止定时与重试调度，等待在途批次至多配置时限，并循环 drain 队列直到为空或达到总排空时限；关闭时仍剩余的事件 MUST 计入剩余或丢弃指标，并输出不含事件内容的日志。事件入队前 MUST 完成全字段 Zod 校验，坏记录 MUST 进入死信计数与字段路径日志，MUST NOT 进入队列或阻塞队头；队列满时 MUST 按丢弃策略计数，且台账故障 MUST NOT 中断模型响应流。

#### Scenario: 关闭时有界排空

- **WHEN** 队列中仍有多批事件时生产进程收到关停信号并调用 close
- **THEN** 客户端在配置时限内循环发送至队列空，关闭后 pending 为 0；若端点持续故障超过时限，剩余条数计入丢弃指标后有界退出，不挂住进程关停

#### Scenario: 坏记录不阻塞队列

- **WHEN** 一条不满足契约 schema 的记录被提交给客户端
- **THEN** 该记录在校验阶段被拒绝并计入死信指标，后续合法记录照常入队与发送

### Requirement: 错误分类词表与聚合一致

contracts SHALL 提供台账 error_class 登记词表与唯一分类映射 `classifyLedgerErrorClass`：`upstream_status_429`、`caller_rpm_limit_exceeded`、`caller_concurrency_limit_exceeded` 归入 429 桶；`upstream_status_403`、`model_not_allowed`、`source_ip_not_allowed` 归入 403 桶；其余非空错误类归入未分类桶。ledger-client 聚合重算 SQL 与 seat-ledger models 聚合路由 MUST 共用 contracts 派生的桶成员列表，MUST NOT 再按字面 `'429'` 与 `'403'` 计数；分类映射 MUST 提供黄金向量，并经 TypeScript 正本与生成数据工件双消费及漂移测试锁定。

#### Scenario: 分类计数两处一致

- **WHEN** 台账中存在 error_class 分别为 `upstream_status_429`、`upstream_status_403`、`model_not_allowed`、`round_timeout` 的终态行
- **THEN** models 聚合与 identity_usage 重算结果的 status_429_count 为 1、status_403_count 为 2，`round_timeout` 不计入任一桶，且对应黄金向量在 Zod 与 ajv/数据工件两侧判定一致

### Requirement: 身份级额度差异核对

额度差异对账 SHALL 先把平台 attempts 用量收敛到身份级（daily 为查询次数合计，weekly 为 token 合计），再与按身份取最新一条的官方快照逐身份比较，MUST NOT 直接按 `(identity_id, model)` 分组与身份级官方总量比较。模型维度明细 MAY 写入报告 note；报告 MUST 保持每身份、每账种、每指标一行。官方快照缺失的身份 MUST 继续跳过而不是产出差异报告。

#### Scenario: 同身份多模型不误报

- **WHEN** 同一身份在一个窗口内使用两个模型产生用量，而官方快照只有身份级总量
- **THEN** 对账只产出身份级一行，平台值为两个模型用量的收敛合计，差额按合计与阈值判定，不产生每个模型一行的虚高差异

### Requirement: 身份聚合服务端分页

`GET /ledger/v1/aggregate/identities` SHALL 复用统一分页解析，接受 `page` 与 `page_size`（默认 page=1、page_size=20、最大 100），响应 MUST 为 `{ items, total, page, page_size }`，total MUST 是当前过滤条件下的身份聚合行总数。非法或超限 page_size MUST 返回 `invalid_page_size`，非法 page MUST 返回 `invalid_parameter`；kinds 过滤语义（缺省查 daily 与 weekly，显式空数组返回空集）MUST 保持不变。

#### Scenario: 分页响应壳与上限

- **WHEN** 客户端以 page=2、page_size=10 请求身份聚合，随后以 page_size=1000 请求
- **THEN** 首次响应包含至多 10 条 items 及与过滤条件一致的 total、page=2、page_size=10；第二次返回 400 `invalid_page_size`

### Requirement: 查询时间范围强制上限

seat-ledger 的列表、聚合与对账窗口 SHALL 经统一时间范围解析：缺省套用近 7 天默认窗口，只提供开始或结束一端时按最大跨度补齐另一端，显式跨度超过 `LEDGER_QUERY_MAX_RANGE_DAYS`（缺省 31 天）MUST 返回 400 `invalid_parameter`。该上限 MUST 覆盖 attempts 列表、models 聚合、identities 聚合、reconciliation 查询与对账 run 窗口，MUST NOT 保留无时间界的全表扫描入口。

#### Scenario: 超界拒绝与单端补齐

- **WHEN** 请求的 from 与 to 相隔超过 31 天，或请求只提供 to 一端
- **THEN** 超界请求返回 400 `invalid_parameter`；单端请求由服务端按最大跨度补齐 from，实际查询使用收敛后的窗口

### Requirement: 台账数据保留期清理

seat-ledger SHALL 运行可配置的保留期清理作业：attempts 流水保留 `LEDGER_RETENTION_DAYS`（缺省 180 天），聚合表、官方快照与对账报告保留 `LEDGER_AGGREGATE_RETENTION_DAYS`（缺省 400 天）；某数据类配置为 0 时 MUST 关闭该类删除。清理 MUST 分批限量提交，产出按表标签区分的删除计数指标与只含表名、批数、行数的脱敏日志，MUST NOT 使用单条长事务或删除未过期数据。

#### Scenario: 分批删除与关闭开关

- **WHEN** 保留作业扫描到超过保留期的 attempts 行，且运维将 LEDGER_RETENTION_DAYS 设为 0
- **THEN** 开启时过期行按批删除并记录每批计数、未过期行保留；关闭时作业不执行任何 DELETE 语句

### Requirement: 结构化日志与脱敏

seat-ledger SHALL 启用结构化 JSON logger，并为每个请求记录与错误响应一致的 `request_id`（采纳合法 `X-Request-Id` 或生成等价关联 ID）。未受控 500 错误 MUST 输出含 request_id 与脱敏错误摘要的 error 日志；authorization、cookie、请求体、查询串、令牌与数据库连接串 MUST 经 redact 处理，MUST NOT 以明文进入日志。错误响应体维持 `{ error: { message, code, request_id } }` 形态，MUST NOT 回显内部错误细节。

#### Scenario: 500 日志可关联且脱敏

- **WHEN** 注入的数据库依赖在处理请求时抛出内含连接串的错误，错误处理器返回 500
- **THEN** 服务端产生一条携带相同 request_id 的 error 日志，日志中的密码、令牌与连接串被 redact，客户端响应仍为不含原始错误内容的 `internal_error`

### Requirement: 通道一按次计量生产接线

assistant-adapter SHALL 在生产装配中把每次尝试终态经 `buildChannel1Event` 组装为合法 channel1 事件并发送到台账写入端点，替代当前仅写日志的 onLedger 回调。一次 GE `streamAssist` 成功查询 MUST 产生一条 `usage.query_count=1` 的事件，MUST NOT 伪造 token 数值；失败与取消尝试 MUST 按契约映射为 failed 事件（取消的 error_class 允许为 null）。台账上报故障 MUST 被隔离在模型流之外，日志 sink MUST 保留为降级出口。

#### Scenario: 按次入账与台账故障降级

- **WHEN** 一次通道一查询成功完成，但台账写入端点暂不可用
- **THEN** 适配器仍向调用方正常返回模型流，本地保留脱敏日志与失败/丢弃指标而不向调用方抛出台账错误；端点恢复后的后续查询照常上报 query_count 为 1 的合法事件

### Requirement: 通道二回合事件与缺失用量标记

agy-shell 与 seat-agent SHALL 经 HTTP sink 上报通道二回合的开始、成功完成、失败、取消与用量缺失记录。成功终态 MUST 携带 contracts 定义的六个 token 字段与 quotatype；失败、取消、超时或用量不可解析时 MUST 使用 contracts 定义的用量缺失形态与登记 reason，MUST NOT 写零值 token 冒充真实用量；中间步估算（usageSource 为 intermediate）MUST NOT 作为终局用量造成双计。seat-agent MUST 把 `LEDGER_URL` 与 `LEDGER_WRITER_TOKEN` 经子进程环境透传给同 Pod 的 agy-shell，令牌 MUST NOT 进入 agy-shell 日志。

#### Scenario: 缺失用量回合如实记账

- **WHEN** 一个通道二回合被取消，或以失败/无终局用量结束
- **THEN** 台账收到对应终态事件，其 usage 为契约定义的缺失标记与登记 reason，不出现伪造的全零 token 用量；成功回合的事件包含完整六字段与 quotatype，且开始事件已先行落为 started 行

### Requirement: 模型未授权错误口径一致

assistant-adapter 对请求模型未命中 GE modelMap 的情况 MUST 返回 HTTP 403 与 contracts 已登记错误码 `model_not_allowed`，与 seat-router 准入链的模型未授权口径一致，MUST NOT 再返回 400 `invalid_request` 形态。响应 MUST 携带 request_id，消息中的模型回显 MUST 继续经过长度限制与脱敏；其余请求体结构校验失败 MUST 保持 400 不变。

#### Scenario: 未命中模型映射返回 403

- **WHEN** 请求体中的 model 不在服务端 modelMap 键集合内
- **THEN** 响应状态为 403 且 error.code 为 `model_not_allowed`；而非法 JSON 或缺少 messages 字段仍返回 400 `invalid_request`

### Requirement: 适配器入站连接与请求超时

assistant-adapter SHALL 为 Fastify 入站服务设置可配置的 `connectionTimeout`、`requestTimeout` 与 `headersTimeout`（`ADAPTER_HTTP_CONNECTION_TIMEOUT_MS` 缺省 10000，`ADAPTER_HTTP_REQUEST_TIMEOUT_MS` 缺省 120000 且不小于上游 GE 超时加缓冲），以回收僵死慢连接。入站请求超时 MUST NOT 终止正常的 SSE 长流式响应；上游调用时限继续由 `GE_UPSTREAM_TIMEOUT_MS` 与 AbortSignal 负责。

#### Scenario: 慢连接回收且长流保留

- **WHEN** 客户端建立连接后长期不发送完整请求，或请求已完整接收且上游持续产出 SSE 分片
- **THEN** 前一种连接在入站超时到点后被回收；后一种流式响应在请求超时阈值之后仍可正常分块完成

### Requirement: 台账服务纯单元测试闸门

seat-ledger SHALL 维护不依赖 PostgreSQL 与网络的 `test/unit/` 纯单测目录，覆盖分页解析、服务间鉴权与越权拒绝、时间范围解析、错误分类谓词、额度身份级收敛、ingest 批量隔离（fastify inject 加 fake pool）、保留分批与日志脱敏。`npm test` MUST 实际执行这些用例；配置 MUST NOT 再以 `passWithNoTests` 让零用例退出 0，`scripts/verify-all.sh` MUST 把 seat-ledger 单测作为合并闸门。

#### Scenario: 零用例不再空跑报绿

- **WHEN** `test/unit` 不存在任何匹配的测试文件
- **THEN** `npm test` 以非零码退出；在当前用例集下 `npm test` 全绿，且 ingest 等 HTTP 用例通过 fastify inject 与 fake 依赖运行，无需真实数据库
