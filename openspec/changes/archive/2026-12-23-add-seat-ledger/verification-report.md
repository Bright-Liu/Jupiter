# add-seat-ledger 验证报告

日期：2026-12-23。对照 `specs/seat-ledger/spec.md` 全部 Scenario 与 `tasks.md` 全部条目逐项核对。

## 1. 全量验证结果

全部通过（DATABASE_URL 均为 `postgres://postgres:postgres@localhost:5433/seat_ledger`）：

| 命令 | 结果 |
| :--- | :--- |
| `shared/ledger-client` `npm test` | 32/32 通过（4 个文件） |
| `shared/ledger-client` `npm run test:integration` | 20/20 通过（4 个文件，含 docker stop 故障注入） |
| `shared/ledger-client` `npm run typecheck` | 通过，无输出 |
| `services/seat-ledger` `npm run test:integration` | 66/66 通过（7 个文件） |
| `services/seat-ledger` `npm run typecheck` | 通过，无输出 |
| `npx openspec validate add-seat-ledger --strict` | `Change 'add-seat-ledger' is valid` |

## 2. Scenario 场景追踪表

spec 实际含 12 个 Scenario。简报与计划文档写的「16 个」是笔误：spec.md 自创建（commit 3eb68f9）以来未改过，`grep -c "Scenario"` 恒为 12，历史版本也无更多场景。下表覆盖全部 12 个，无遗漏。测试文件路径相对仓库根。

| # | Scenario | 落实测试 | 落实实现 |
| :-- | :--- | :--- | :--- |
| 1 | 一次请求换两个身份 | `shared/ledger-client/test/integration/idempotency.test.ts`「换号：同 correlation_id 两条 end（attempt_no 1、2）落两行，switched_identity 各自正确」；`services/seat-ledger/test/integration/api.test.ts`「correlation_id filter hits both attempts of one request」 | `writer.ts` end 插入按 `(correlation_id, attempt_no)` 仲裁；迁移中该组合唯一索引 |
| 2 | 重复结束事件 | `idempotency.test.ts`「同一 attempt_id 的 end 重复投递：仍 1 行，改值后的 token 覆盖落库而非累加」；`shared/ledger-client/test/integration/writer.test.ts`「同一 attempt_id 的结束事件重复 flush 不产生重复行」；`shared/ledger-client/test/integration/aggregate.test.ts` 用例 3「重复投递同一 end 事件后再 flush → 计数不变」 | `writer.ts` `ON CONFLICT (correlation_id, attempt_no) DO UPDATE`（见 Ruling-10） |
| 3 | 禁止字段 | `shared/ledger-client/test/unit/events.test.ts`「usage.total_tokens 为负数时抛错，issues 含字段路径且不回显数值」「显式传入非法 attempt_id 被拒，且不回显该值」；`shared/ledger-client/test/unit/writer.test.ts` 用例 2（非法事件不进队列）；`services/seat-ledger/test/integration/snapshots.test.ts` 禁存键深度递归拒绝两条 | `events.ts` `LedgerValidationError` 只含字段路径；contracts `ledgerEventSchema` strict 校验；snapshots 路由 `FORBIDDEN_LEDGER_FIELDS` 递归拒键 |
| 4 | 数据库短暂不可用 | `shared/ledger-client/test/integration/writer.test.ts`「停库时连发 50 个事件全部同步返回，起库后队列余量恢复写入」（docker stop 注入）；unit writer 用例 4（重试不丢行）、用例 5/6（溢出与预算耗尽丢弃计数） | `writer.ts` 有界队列（容量 10000、溢出驱逐最旧 end）+ 指数退避（上限 5s）+ `writeDropped` 计数；`queue.ts` |
| 5 | 有开始无结束 | `shared/ledger-client/test/integration/hung.test.ts` 5 条（超时返回且 status 仍 started、成功行不返回、未超时不返回、limit、快照语义）；`services/seat-ledger/test/integration/api.test.ts`「channel and status filters hit their subsets」（status=started 可查询识别） | `hung.ts` `scanHungAttempts`（只读、partial index）；服务侧 `HungScanner` + `jupiter_ledger_hung_attempts` gauge |
| 6 | 按近七天排序使用情况 | `aggregate.test.ts` 用例 5「queryIdentityUsage 返回两表行、window_start 降序；since 过滤生效」；`api.test.ts`「passes through rows for one identity across both tables, default since excludes 20-day-old windows」「kinds=daily / kinds=weekly map to the matching table only」「until pushes the window back to include older rows」「matches queryIdentityUsage output verbatim」 | `aggregate.ts` `queryIdentityUsage`（daily+weekly 两表 UNION，原始聚合值与窗口边界）；`routes/aggregate.ts` 透传 |
| 7 | 通道一聚合 | `aggregate.test.ts` 用例 2「channel1 两条成功事件 → daily 表 query_count=2、token 列全 0」；`api.test.ts`「aggregates per model with Task 7 count semantics (sum of tokens, channel1 query count)」 | `writer.ts` `buildEndInsert`（channel1 仅 query_count=1，token 列 NULL）；`aggregate.ts` 重算 |
| 8 | 请求下钻 | `api.test.ts`「returns the whitelisted projection with all five field groups」（含身份、结果、耗时、用量，无提示词与令牌字段）+「returns 404 not_found for an unknown attempt id」；`auth.test.ts` caller key 403 | `routes/attempts.ts` 28 列白名单投影、SQL 全参数化 |
| 9 | 分页上限 | `api.test.ts`「page_size=101 is rejected with 400 invalid_page_size」「page_size=0 is rejected with 400 invalid_page_size」「omitting paging params applies defaults page=1 page_size=20」及 total 断言 | `pagination.ts` `parsePagination`（默认 20、上限 100、`/^\d+$/` 纯数字解析） |
| 10 | 额度差异 | `services/seat-ledger/test/integration/reconciliation.test.ts` 用例 1「周窗 token 差 20% → flagged，diff_value 正确，attempts 表行不变」、用例 2（阈值内 ok）、用例 3（无快照不产出）、用例 7（flagged 计入指标）、用例 8（ops 禁 POST） | `reconciliation/quota-diff.ts` `runQuotaDiff`（对比平台聚合与官方快照，不修改身份状态）；`routes/reconciliation.ts` |
| 11 | 无共同请求标识 | `reconciliation.test.ts` 用例 4「导入 100/90 平台 95/88 → aggregate_only 四计数正确，note 含聚合核对」、用例 5（无导入数据 0 行）、用例 6（过滤与分页） | `reconciliation/aggregate-check.ts`（候选行就地回填 platform_*，status 恒 aggregate_only）+ `newapi-import` 路由（不连 New API 业务表，官方数值只来自请求体） |
| 12 | 数据库故障 | `services/seat-ledger/test/integration/health-metrics.test.ts` case 2「ready flips to 503 while postgres is down and recovers to 200」、case 3（空库迁移 pending 503）；`isolation.test.ts`「checkReady flips with database availability across a docker stop/start cycle」 | `routes/health.ts`（live 恒 200 不触库；ready 走 `checkReady`：SELECT 1 + 迁移状态）；`db/client.ts` |

## 3. 跳过项

- **5.1 控制台台账接线**：未做，tasks.md 保持未勾。原因：涉及 `web/console/`，在本 change 的禁改边界上，控制台五子视图与请求监控页的 live 数据适配另行 change 承接。台账查询 API（attempts、aggregate、snapshots、reconciliation）已就绪，控制台可直接消费。

## 4. 三处偏差裁定（tasks/design 与实现的差异，均已记录）

1. **查询错误码为服务局部集**：spec 未定义错误码清单；实现使用 seat-ledger 局部错误码集（`invalid_parameter`、`invalid_page_size`、`admin_auth_required`、`admin_role_denied`、`not_found`、`internal_error`），不占用 contracts 平台准入码。README 第 8 节已列出。
2. **快照 POST 端点为 D3 补充**：design.md D3 只写了快照保存与查询；实现补了 `POST /ledger/v1/snapshots`（admin 写入、六列 ON CONFLICT 幂等）作为快照数据的唯一入口，`GET /ledger/v1/snapshots` 供查询。
3. **聚合为重算式**：spec 只要求聚合正确；实现采用 DELETE+INSERT...SELECT 按受影响分组键在写入事务内重算（design.md 未限定增量或重算），幂等由重算天然保证（`aggregate.test.ts` 用例 3 固化）。

## 5. 执行裁定对产物的影响（SDD 台账 Ruling-8/9/10）

- **Ruling-8**（isolation 用例改写）：超级用户连接下「显式限定名 SELECT seat_control.callers 必须报错」物理不可通过。落地为 `isolation.test.ts` 三断言：迁移不触碰 seat_control + 无限定名 callers 报 42P01（钉死 search_path 语义）+ DROP SCHEMA 后限定名 42P01；生产防线上改为凭据权限控制，测试注释已写明。
- **Ruling-9**（Task 5 三次代理退化，controller inline TDD）：不影响产物正确性；writer 实现与 9 条单测由 controller 按 executing-plans 式 TDD 完成，随后独立评审 APPROVE（Important×2 + Minor×4 修复后回归全绿）。
- **Ruling-10**（单条 INSERT 不能挂两个 ON CONFLICT，实测 42601）：幂等仲裁键统一为 `(correlation_id, attempt_no)`——start 行 DO NOTHING、end 行 DO UPDATE；attempt_id 仅留 PRIMARY KEY 兜底。spec 的幂等不变量全覆盖，`idempotency.test.ts` 5 条用例固化四不变量。

## 6. 指标与账种口径说明

- **六个 ledger 指标名未入 contracts `METRIC_CATALOG`**：`jupiter_ledger_write_success_total`、`jupiter_ledger_write_failures_total`、`jupiter_ledger_write_dropped_total`、`jupiter_ledger_hung_attempts`、`jupiter_ledger_query_duration_ms`、`jupiter_ledger_reconciliation_diffs_total` 目前定义在 `services/seat-ledger/src/metrics.ts`。登记进 `METRIC_CATALOG` 走后续 contracts change。
- **`functional` 账种维度保留未产出**：迁移的 daily 表 CHECK 允许 `functional`，`deriveLedgerKind` 会把非通道一/二的组合归入 functional 并按 daily 窗口聚合；但当前没有事件生产方产出 functional 行，quota_diff 的 functional 双行 metric 名只写在 note 文本。生图/视频口径接入时扩展。

## 7. 遗留项清单

从 SDD 台账汇总，均为不阻塞验收的延后处理项：

1. createLedgerPool 未设 connectionTimeoutMillis，DB 不可达时 SIGTERM 关停可能无限挂起——接入写入生产者后补关停超时。
2. attempts_started_idx 仅单列 status，大表下 ORDER BY+LIMIT 需额外排序，后续迁移可改 (status, received_at)。
3. quota_diff 重复 run 同窗口累积重复报告行（无去重，运维影响提示）。
4. quota_diff 行 channel 恒 NULL 使 GET channel 过滤命中不了 daily/weekly 报告行。
5. functional 双行 metric 名只在 note 文本（迁移无 metric 列的既有限制）。
6. /aggregate/models 接受 correlation_id/identity_id/status/model 无害超集，spec sync 时登记。
7. GET snapshots 的 from/to 过滤与排序未覆盖（复用件逻辑正确，简报未要求）。
8. 快照 payload 顶层数组被 400 拒绝（z.record 所致，多拒不误存；留意官方真实返回形态）。
9. 六个 ledger 指标未入 METRIC_CATALOG（待新的 contracts change 登记）。
10. functional 账种保留未产出（生图/视频口径接入时扩展）。
11. 聚合跨窗口暂态双计（keyed recompute 固有：事件窗口归属取 finished_at，跨窗口重试会在两个窗口各计一次，代码注释已标注）。

## 8. 合并门修正（2026-12-23）

主会话合并前对分支做了依赖声明与夹具扫描，修正三处后重跑第 1 节全部命令，结果与上表一致：

- seat-ledger 源码直接 import `zod`，但 `package.json` 未声明。此前能通过是沿目录向上解析到了仓库根的 `node_modules`，单独部署该服务会在加载阶段失败。已在 `dependencies` 声明 `zod ^4.6.7` 并同步服务自己的锁文件。原遗留项「补 zod 声明」随之关闭，它不需要动根锁文件。
- 测试夹具 `seat.scope` 用了真实 GCP 项目标识，已统一改为虚构值 `sample-ge-project`（契约只要求 `scope` 为非空字符串）。
- 根 `package-lock.json` 补入 `shared/ledger-client` 工作区条目，保证根目录 `npm ci` 与工作区清单一致。

## 9. 结论

12 个 Scenario 全部有测试或实现落实，tasks.md 1.1–4.3 与 5.2、5.3 已完成，5.1 明确跳出本 change。全量验证通过，`openspec validate --strict` 通过。遗留项 11 条均为延后处理，不影响本 change 归档。
