## Why

seat-router 与两个通道适配器需要记录每次上游尝试、按身份聚合用量并核对官方额度。现有 `seat_control.admin_audit` 只记录管理操作，不能回答「哪个身份、哪次请求、消耗了多少、为什么换号」。后续调度、容量和控制台台账页都依赖同一份坐席台账。

本 change 先建台账写入 SDK、PostgreSQL 存储与只读查询 API，让生产组件可以并行接入；查询 API 同时供控制台台账页与请求监控页使用。

## What Changes

- 新增 `shared/ledger-client/`：依据 contracts 台账事件 schema 提供批量写入、身份用量聚合查询与写入失败指标。
- 新增 `services/seat-ledger/`：独立 PostgreSQL schema（`seat_ledger`）与版本化迁移、只读查询 HTTP API、额度快照与对账任务。
- 记录回合级请求汇总与每次上游尝试（`attempt_id`），覆盖关联、坐席、结果、用量、时间五组字段。
- 提供按 caller、模型、身份、时间、状态过滤的分页查询，以及按模型、按身份的聚合。
- 提供官方 usage 快照与两侧请求量聚合核对；差异只生成核对报告，不调整 New API 员工账单。
- 增加控制台台账页五子视图与请求监控页的 live 数据接线。

不在本 change 内：

- 员工计费、价格、部门分摊、月结。
- 坐席选择、冷却判定与熔断执行（归 add-seat-pool-scheduling）。
- 官方 `agy -p /usage` 的采集执行（由调度侧提供快照来源；本 change 只存快照并核对）。
- 直接读取 New API 数据库表。

## Capabilities

### New Capabilities

- `seat-ledger`: 坐席尝试与用量台账的写入、存储、聚合查询、额度核对、保留边界和控制台数据接口。

### Modified Capabilities

无。

## Impact

- 新增 `shared/ledger-client/`、`services/seat-ledger/`；不修改 `services/seat-router/`，可与 Wave 1 其他支线并行。
- 依赖 `@jupiter/contracts` 的 `LedgerEvent`、关联 ID 与指标定义，不得另定义事件字段。
- 与 seat-router 共用 PostgreSQL 实例时使用独立 schema `seat_ledger`，固定 `search_path`，不访问 `seat_control` 与 New API 表。
- 控制台通过本服务查询台账；管理凭证校验与 seat-router 的 admin/ops 语义保持一致。
