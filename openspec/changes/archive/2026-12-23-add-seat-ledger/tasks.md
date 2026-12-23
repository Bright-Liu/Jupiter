## 1. 工程与迁移

- [x] 1.1 创建 `services/seat-ledger/`（Node 22、TypeScript、Fastify、pg、Vitest）并接入 workspace，预期 typecheck 与空测试通过，不修改 `services/seat-router/`。
- [x] 1.2 创建 `seat_ledger` schema 与 node-pg-migrate 迁移：attempts、聚合表、usage_snapshots、reconciliation_reports，预期空库迁移成功、重复执行不重复建表，迁移记账表与业务表同 schema。
- [x] 1.3 建立固定 `search_path` 的连接池、迁移状态检查、优雅关闭与健康端点，预期集成测试证明无法访问 New API 表且 ready 随数据库故障变化。

## 2. 写入 SDK

- [x] 2.1 创建 `shared/ledger-client/`，复用 contracts 的 `LedgerEvent` 类型与校验，实现 attempt 开始/结束事件构造与 `attempt_id` 生成，预期非法事件与禁止字段测试通过。
- [x] 2.2 实现有界队列、批量插入、指数退避与队列丢弃指标，预期数据库故障注入下调用方不被阻塞、恢复后继续写入，丢弃计数准确。
- [x] 2.3 实现同一 attempt_id 结束事件 upsert 与 `(correlation_id, attempt_no)` 唯一约束，预期重复结束事件不重复计数。
- [x] 2.4 实现悬挂尝试扫描与指标，预期超过结束超时的开始事件被识别且不被标记为成功。

## 3. 聚合与查询

- [x] 3.1 实现按身份、账种、窗口、模型的用量聚合更新与查询，预期通道一按次、通道二按六 token 字段分别正确汇总，重复事件不重复累加。
- [x] 3.2 实现尝试明细、详情、模型聚合、身份聚合 SQL 与分页上限，预期集成测试覆盖过滤、总数、时间范围与无界 page_size 拦截。
- [x] 3.3 实现 admin/ops 认证与 caller key 拒绝，预期 admin 可查询和触发对账、ops 按设计只读、caller key 返回 401/403。
- [x] 3.4 实现 `/health/live`、`/health/ready`、`/metrics` 与日志脱敏，预期故障场景和敏感字段断言通过。

## 4. 快照与对账

- [x] 4.1 实现官方 usage 快照写入与查询，预期同一身份、账种、采集时间的重复快照幂等，reset_time 正确保存。
- [x] 4.2 实现坐席额度差异报告，预期构造平台用量与官方快照后输出差额、阈值状态与待核对清单，且不修改身份状态。
- [x] 4.3 实现 New API 日志导出或只读数据的时间窗聚合导入，预期无共同请求 ID 时只生成聚合核对并明确标注，不直接连接 New API 业务表。

## 5. 控制台接线与验收

- [x] 5.1 为控制台台账五子视图与请求监控页增加 live 数据适配，预期筛选、分页、详情下钻使用真实 API；后端无数据时显示空态而非伪造数据。（由 add-console-ledger-live 承接完成，2026-12-23 合并 f977811；live 数据源在 seat-ledger 部署后接通，缺数据时数据集模式显示空态）
- [x] 5.2 运行单元与真实 PostgreSQL 集成测试、typecheck、`openspec validate add-seat-ledger --strict`，预期全部通过；场景追踪覆盖 spec 每个 Scenario。
- [x] 5.3 在 README 写明迁移、保留期、队列容量、对账数据导入与回滚步骤，预期新环境可按命令执行并判断成功与失败。
