## Context

生产设计篇 §12.2 定义了台账五组字段与三层对账边界。contracts 已冻结 `LedgerEvent`、关联 ID 和指标命名（`shared/contracts/src/ledger-event.ts`、`correlation.ts`、`metrics.ts`）。本 change 只实现坐席台账，不复制 New API 员工账务。

Wave 1 要求 ledger 与 agy-runtime、assistant-adapter、admin-console 并行，因此写入端以独立 workspace SDK 交付，查询端以独立服务交付，避免所有支线同时修改 seat-router。

## Goals / Non-Goals

**Goals:**

- 每次上游尝试可追溯，`attempt_id` 唯一，重复投递不产生重复账。
- 台账写入不阻断已经开始的模型响应；写入失败有指标与日志。
- 提供控制台所需的分页明细、聚合与核对数据。
- 与 New API 只做关联标识或时间窗聚合核对。

**Non-Goals:**

- 不做员工账单、价格与分摊。
- 不做调度决策；调度侧读取聚合，但判定规则归 scheduling。
- 不做日志检索平台或长期归档系统；保留期由部署配置决定。

## Decisions

### D1: 存储与迁移

独立 schema `seat_ledger`，表：

- `attempts`：一次上游尝试一行，主键 `attempt_id`，唯一 `(correlation_id, attempt_no)`；关联字段 `correlation_id`、`new_api_request_id`、`caller_id`、`model`、`channel`。
- `identity_usage_daily` / `identity_usage_weekly`：按身份、账种（日池、周池、功能账）、窗口起点聚合，供均衡出票与控制台使用。
- `usage_snapshots`：官方 `agy -p /usage` 或其他官方口径快照，含 `reset_time`、原始桶类型与采集时间。
- `reconciliation_reports`：按时间窗、通道、模型生成的两侧请求量与额度差异。

迁移使用 node-pg-migrate，记账表与业务表都落在 `seat_ledger`，沿用 foundation 已修正的 schema 参数经验。

### D2: 写入 SDK 的可靠性边界

`ledger-client` 提供有界队列与批量插入。请求开始与结束各产生事件；同一 `attempt_id` 的结束事件以 upsert 更新结果与用量，重复投递幂等。

响应已经开始后，台账写入失败不得中断流。队列满时丢弃最旧的待写结束事件并递增 `ledger_write_dropped_total`，同时记录不含提示词的错误日志。请求开始事件可用于发现「有开始无结束」的悬挂尝试。

### D3: 查询服务与鉴权

`services/seat-ledger/` 提供内网 HTTP API：

- `GET /ledger/v1/attempts`、`GET /ledger/v1/attempts/:attemptId`
- `GET /ledger/v1/aggregate/models`、`/aggregate/identities`
- `GET /ledger/v1/reconciliation`
- `GET /health/live`、`/health/ready`、`/metrics`

管理凭证使用与 seat-router 相同的 `ADMIN_TOKENS`、`OPS_TOKENS` 与恒定时间比较；admin 可触发对账任务，ops 与 caller key 只读或不可访问写操作。所有列表分页上限与 foundation 管理 API 一致。

### D4: 对账三层边界

1. 员工计费在 New API 内完成，本服务不生成员工账。
2. 坐席额度核对：把聚合用量与 `usage_snapshots` 对比，输出差额，不自动修正身份状态。
3. 两侧总量核对：优先按 `new_api_request_id` / `correlation_id` 关联；拿不到时只按时间窗、通道、模型比较请求数与成败数，不宣称逐请求还原。

New API 数据来自日志 API、导出文件或只读副本；本服务不直接连接其业务表。

### D5: 敏感信息

只存 contracts 允许的字段。禁止员工邮箱、New API 原始令牌、提示词正文、员工计费金额。查询响应也不返回这些字段；请求详情只展示已脱敏的错误分类与元数据。

### D6: 控制台接线

控制台通过 `VITE_LEDGER_API_BASE` 访问查询服务。台账五子视图与请求监控页的 live 数据由本 change 接线；页面组件与 mock fixtures 已在 add-admin-console 定义，不重做视觉。

## Risks / Trade-offs

- 异步批量写入可能在进程崩溃时丢失少量结束事件：以开始事件、悬挂尝试指标和对账差异发现，不宣称强一致。
- 聚合表与明细表可能延迟：控制台显示数据截止时间；调度若要求实时余额，应以 Redis 计数与官方快照为准，聚合表只做出票排序参考。
- 独立查询服务增加一份部署与凭证配置：换取并行开发边界与故障隔离；后续确有需要再并入 seat-router。

## Open Questions

无。保留期具体天数由部署配置决定，不改变表结构。
