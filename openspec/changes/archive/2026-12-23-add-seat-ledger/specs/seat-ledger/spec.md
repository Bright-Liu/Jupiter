## Purpose

记录每次上游尝试与身份用量，提供坐席维度的查询、聚合和额度核对，支撑调度、容量与控制台，同时明确不承担 New API 员工计费。

## ADDED Requirements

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
