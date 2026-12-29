# @jupiter/ledger-client

坐席台账写入 SDK：供各服务把上游尝试事件批量写入 seat-ledger 的 `attempts` 表。查询侧（尝试明细、聚合、对账）由 seat-ledger 服务的 HTTP API 承担，本包不提供查询客户端。

## 接入三步

### 第一步：建连接池

用 `createLedgerPool(databaseUrl)` 创建连接池（连接池即复用数据库连接的对象，避免每次写入重新建连）。每个物理连接在建立时自动执行 `SET search_path TO seat_ledger`，业务查询无需再写 schema 前缀。

```ts
import { createLedgerPool } from '@jupiter/ledger-client';

const pool = createLedgerPool('postgres://postgres:postgres@localhost:5433/seat_ledger');
```

- 成功判断：连接串可达时后续写入正常；不可达时事件进队列等待，调用方不受影响（见故障语义）。
- seat-ledger 服务内的等价封装是 `createDb`（含一次 `SELECT 1` 连通性验证），服务侧代码优先用它。

### 第二步：创建 LedgerClient

```ts
import { LedgerClient } from '@jupiter/ledger-client';

const client = new LedgerClient(pool, {
  onDropped: (kind) => console.warn('ledger event dropped:', kind),
  onError: (error) => console.error('ledger write error:', error),
});
```

- 构造即启动定时 flush（默认每 200ms 一批，批上限 100 行），无需显式 start。
- 可调项都有默认值：`capacity` 10000、`batchSize` 100、`flushIntervalMs` 200、`maxRetries` 5、`baseBackoffMs` 100。除回调外一般不用改。
- 进程退出前调用 `await client.close()`：停定时器并尽力写出最后一批（失败不抛错，只计数）。

### 第三步：start/complete 调用约定

一次上游尝试登记两个事件：

```ts
// 开始：同步返回 StartRecord，事件先入队、不等落库
const record = client.startAttempt({
  channel: 'channel2',
  caller_id: 'agy-runtime',
  correlation_id: 'req-8f3a2b1c', // 同一请求内所有尝试共用，最短 8 字符
  model: 'gemini-2.5-pro',
  identity_id: 'id-001',
  scope: 'gemini',
  pod: 'pod-a',
  slot: 3,
  internal_session_id: 'sess-xyz',
  switched_identity: false,
  attempt_no: 1, // 同一 correlation_id 内从 1 递增，(correlation_id, attempt_no) 唯一
});

// 结束：把 attempt_id 带回事件里；字段结构以 contracts 的 ledgerEventSchema 为准
client.completeAttempt({
  channel: 'channel2',
  correlation: { attempt_id: record.attempt_id, correlation_id: record.correlation_id, caller_id: record.caller_id, model: record.model },
  seat: { identity_id: record.identity_id, scope: record.scope, pod: record.pod, slot: record.slot, internal_session_id: record.internal_session_id },
  result: { status: 'success', error_class: null, switched_identity: false, attempt_no: 1, first_chunk_ms: 120, total_ms: 900 },
  usage: { prompt_tokens: 100, candidates_tokens: 50, thoughts_tokens: 0, cached_tokens: 0, total_tokens: 150, quotatype: 'paid' },
  time: { received_at: record.received_at, started_at: record.started_at, finished_at: new Date().toISOString(), window_reset_at: null },
});
```

约定要点：

- `attempt_id` 由 SDK 生成（`att_` 前缀），调用方从 `startAttempt` 返回值取。入参显式携带时原样复用（不覆盖），并补 `att_<uuid>` 形态校验；直连 PG 与 HTTP 两条路径口径一致。
- 结束事件按 contracts 的 zod schema（schema 即数据校验规则）按通道判别校验：通道一（channel1）按查询次数计量，只接受 `query_count`；通道二（channel2）必须带六个 token 字段与 `quotatype`。非法事件抛 `LedgerValidationError`，不进队列。
- 换身份重试：同一 `correlation_id` 再调一次 `startAttempt`，`attempt_no` 加 1，`switched_identity` 置 `true`。
- 事件里禁止携带员工邮箱、New API 原始令牌、提示词正文与员工计费金额，校验会拒绝；校验错误只报字段路径，绝不回显字段值。

## 故障语义

核心承诺：台账故障绝不阻塞调用方。`startAttempt` 与 `completeAttempt` 只入队、同步返回、不触库，模型流不受台账可用性影响。

数据库故障期间的完整行为：

- 批量写入失败按指数退避重试：等待 `baseBackoffMs * 2^n`（上限 5 秒），批次原样放回队头，恢复后自动继续写入。
- 重试预算耗尽（默认超过 5 次）：按队列策略牺牲一项（优先最旧的 end 事件）并从头退避，牺牲计入丢弃。
- 队列满（默认 10000）：溢出时先驱逐最旧的 end 事件；队列只剩 start 事件时才驱逐最旧的 start 事件。
- 每次丢弃触发 `onDropped(kind)` 回调并累加 `writeDropped` 计数；写入失败触发 `onError` 回调并累加 `writeFailure`。
- 悬挂尝试：只有开始事件且超过超时（服务端默认 5 分钟）的行由服务端扫描识别，只读不改状态，后到的结束事件 upsert 吸收，不伪造成功结果。

计数快照用 `client.getCounters()`，返回 `writeSuccess`、`writeFailure`、`writeDropped`、`hungAttempts` 四项。丢弃持续增长说明队列容量或数据库吞吐不足，需要在调用方告警。
