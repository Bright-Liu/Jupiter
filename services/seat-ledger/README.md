# seat-ledger

坐席台账服务：接收各服务经 `@jupiter/ledger-client` 写入的上游尝试事件，落库到独立的 PostgreSQL schema `seat_ledger`，并提供尝试明细、用量聚合、官方快照与对账报告的查询 API。本服务不承担 New API 员工计费。

## 1. 启动依赖

本地开发只需要一个 PostgreSQL 16 实例，由 compose 文件提供（compose 即 Docker Compose，一个容器编排工具）。

```bash
cd services/seat-ledger && docker compose up -d
```

- 成功输出：`Container jupiter-ledger-postgres  Started`（首次还会出现 `Created` 与 `Pulling`）。
- 确认就绪：`docker compose ps` 中 `jupiter-ledger-postgres` 状态为 `Up ... (healthy)`。healthcheck 用 `pg_isready` 探测，最多 20 次、每次间隔 5 秒。
- 连接串固定为 `postgres://postgres:postgres@localhost:5433/seat_ledger`（宿主机 5433 映射容器 5432）。凭据仅供本地开发，不得用于生产部署。

## 2. 迁移执行与校验

迁移由 node-pg-migrate 执行（一个 PostgreSQL 迁移工具），迁移文件在 `migrations/` 下，记账表 `pgmigrations` 与业务表同住 `seat_ledger` schema。

```bash
DATABASE_URL=postgres://postgres:postgres@localhost:5433/seat_ledger npm run migrate
```

- 成功输出：node-pg-migrate 逐行打印执行的迁移名，最后一行 `> 1 migrations ran`；重复执行输出 `> No migrations to run!`。
- 服务启动时会自动再跑一次迁移（`startLedgerServer` 先迁移后监听），手工执行主要用于 CI 与排障。

校验迁移状态用 `getMigrationStatus(pool)`（`src/db/client.ts`），返回磁盘文件与记账表的对比：

- `applied`：已登记的迁移名列表。
- `pending`：磁盘上存在但未应用的迁移名。`pending` 为空数组即迁移已到位。

也可以直接查记账表确认：

```bash
docker exec jupiter-ledger-postgres psql -U postgres -d seat_ledger \
  -c "SELECT name FROM seat_ledger.pgmigrations ORDER BY name"
```

- 成功输出：一行一个迁移名，当前应有 `20261222120000_init_ledger_schema`。

## 3. 环境变量

全部配置来自环境变量。缺失或非法时进程启动失败，错误信息只列出变量名，不回显任何值。

| 变量 | 默认值 | 语义 |
| :--- | :--- | :--- |
| `DATABASE_URL` | 无（必填） | 台账库连接串，例如 `postgres://postgres:postgres@localhost:5433/seat_ledger` |
| `ADMIN_TOKENS` | 无 | admin 角色 token 集合，逗号分隔；可查询全部数据并触发对账。两组 token 至少一组非空，否则启动失败 |
| `OPS_TOKENS` | 无 | ops 角色 token 集合，逗号分隔；只读运维视角（GET 端点） |
| `PORT` | `3100` | HTTP 监听端口 |
| `HUNG_TIMEOUT_MS` | `300000` | 悬挂尝试判定超时（毫秒）：开始事件超过该时长仍无结束事件即计为悬挂 |
| `HUNG_SCAN_INTERVAL_MS` | `30000` | 悬挂尝试扫描间隔（毫秒） |
| `RECONCILIATION_DIFF_THRESHOLD_PCT` | `5` | 对账差额告警阈值（百分比），超过即标记 `flagged` 待人工核对 |

数值变量必须是正整数，`0`、小数与非数字都会导致启动失败。

## 4. 保留期

当前版本不自动清理任何台账数据，`attempts`、聚合表、`usage_snapshots` 与 `reconciliation_reports` 会无限增长。保留期由部署配置决定，需要时按下面的 SQL 形态定期执行（删除窗口按需调整，不建议默认启用）：

```sql
DELETE FROM seat_ledger.attempts WHERE received_at < now() - interval '180 days';
DELETE FROM seat_ledger.identity_usage_daily WHERE window_start < now() - interval '180 days';
DELETE FROM seat_ledger.identity_usage_weekly WHERE window_start < now() - interval '365 days';
DELETE FROM seat_ledger.usage_snapshots WHERE collected_at < now() - interval '180 days';
DELETE FROM seat_ledger.reconciliation_reports WHERE window_start < now() - interval '180 days';
```

每条语句独立执行，删除前先用同条件的 `SELECT count(*)` 估算行数。

## 5. 队列容量与丢弃语义

写入队列在服务进程内的 `LedgerClient`（`@jupiter/ledger-client`）中，容量默认 10000 条事件，满了不阻塞调用方，按策略驱逐：

- 溢出时优先驱逐最旧的 end 项（结束事件）；队列里只剩 start 项时才驱逐最旧的 start 项。
- 数据库写入失败按指数退避重试（100ms 起、每次翻倍、上限 5 秒）；重试预算（默认 5 次）耗尽后按同一策略牺牲一项再从头退避。
- 每次驱逐计入 `writeDropped` 计数并触发 `onDropped` 回调，`/metrics` 的 `jupiter_ledger_write_dropped_total` 反映累计值。

丢弃只影响台账完整性，不影响调用方业务。`writeDropped` 持续增长说明队列容量或数据库吞吐需要调整。

## 6. 对账数据导入格式与示例

对账数据通过 HTTP 接口导入，服务不直接连接 New API 的任何表。第一步导入官方聚合计数（仅 admin token）：

```bash
curl -X POST http://localhost:3100/ledger/v1/reconciliation/newapi-import \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json" \
  -d '{
    "window_start": "2026-12-22T00:00:00Z",
    "window_end": "2026-12-23T00:00:00Z",
    "channel": "channel2",
    "model": "gemini-2.5-pro",
    "requests": 100,
    "successes": 90,
    "source": "log_export_csv"
  }'
```

- 字段说明：`requests` 与 `successes` 是该窗口的官方请求总数与成功数（非负整数）；`channel` 与 `model` 可省略；`source` 记录导出来源（如 `log_export_csv`），写入报告行的 note。
- 成功输出：HTTP 201，返回一条 `status` 为 `aggregate_only` 的报告行，`platform_requests` 与 `platform_successes` 为 `null`。

第二步触发比对（仅 admin token）：

```bash
curl -X POST http://localhost:3100/ledger/v1/reconciliation/run \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json" \
  -d '{
    "kind": "aggregate_check",
    "window_start": "2026-12-22T00:00:00Z",
    "window_end": "2026-12-23T00:00:00Z",
    "channel": "channel2",
    "model": "gemini-2.5-pro"
  }'
```

- 成功输出：HTTP 200，`report_rows` 中原候选行的 `platform_*` 四个计数被回填，note 保留导入来源。
- `kind` 也可以是 `quota_diff`（对比平台聚合与官方快照，按身份逐行输出差额与阈值状态）。

查询报告（admin 与 ops 均可）：

```bash
curl "http://localhost:3100/ledger/v1/reconciliation?page_size=20" \
  -H "Authorization: Bearer $ADMIN_TOKEN"
```

- 成功输出：HTTP 200，`items` 为报告行数组，`total` 为总数。

## 7. 回滚步骤

服务停机顺序（给进程发 SIGTERM 即自动按此顺序执行，见 `src/server.ts`）：

1. `scanner.stop()`：停止悬挂尝试扫描定时器。
2. `client.close()`：尽力写出队列中最后一批事件。
3. `app.close()`：停止接收新 HTTP 请求。
4. 连接池 `pool.end()`：关闭全部数据库连接。

回滚操作按场景选择：

- 回滚服务版本：发 SIGTERM 停进程，部署旧版本重启。schema 保留不动，旧版本可继续读写。
- 回滚数据：本 change 不提供 down migration（沿用 foundation 的策略，保留台账数据）。确认要清空数据时执行 `docker compose down -v` 删除容器与数据卷，再按第 1、2 节重建。
- 彻底下线：先 SIGTERM 停服务，再执行 `psql -c "DROP SCHEMA seat_ledger CASCADE"` 删除全部台账对象。此操作不可恢复，执行前确认不再需要台账数据。

## 8. 成功与失败判断

健康与指标端点（`/metrics` 需要 admin 或 ops token）：

| 端点 | 健康表现 | 故障表现 |
| :--- | :--- | :--- |
| `GET /health/live` | 恒 200 `{"status":"ok"}`（不触库） | 进程假死时探针超时 |
| `GET /health/ready` | 200 `{"status":"ok"}` | 数据库不可达或迁移未跑完时 503 `{"status":"unavailable"}`，恢复后自动回 200 |
| `GET /metrics` | 200，Prometheus 文本格式 | token 无效或缺失时 401/403 |

`/metrics` 必须包含六个指标名：`jupiter_ledger_write_success_total`、`jupiter_ledger_write_failures_total`、`jupiter_ledger_write_dropped_total`、`jupiter_ledger_hung_attempts`、`jupiter_ledger_query_duration_ms`、`jupiter_ledger_reconciliation_diffs_total`。

日志特征：

- 启动失败且日志含 `missing or invalid environment variables:`：环境变量配置错误，变量名在冒号后列出。
- 日志含 `[seat-ledger] hung scan failed:`：悬挂扫描查询失败，通常伴随数据库故障，`jupiter_ledger_hung_attempts` 会停在旧值。
- `jupiter_ledger_write_dropped_total` 持续增长：数据库写入能力不足或队列溢出，按第 5 节排查。
- 台账 API 的错误码是服务局部集：`invalid_parameter`、`invalid_page_size`、`admin_auth_required`、`admin_role_denied`、`not_found`、`internal_error`。错误消息只含字段名，不含提交值与 token。
