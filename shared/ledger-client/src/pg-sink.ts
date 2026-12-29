/**
 * 台账服务端持久化面（complete-ledger-pipeline tasks 2.1 / design.md D1）。
 *
 * 职责：把一批已通过校验的 start/end 事件在单事务里 upsert 进
 * seat_ledger.attempts，并在同一事务内、COMMIT 之前做受影响分组的聚合重算。
 * 消费方有两类：
 * - seat-ledger 的 ingest 路由（HTTP 批量事件的落库终点）；
 * - LedgerClient（pg 直写传输，见 writer.ts；seat-ledger 进程内 hung/close 接线）。
 *
 * 事务边界（design.md D3/D4）：BEGIN → start 批量 INSERT（ON CONFLICT
 * (correlation_id, attempt_no) DO NOTHING）→ end 批量 INSERT（DO UPDATE）→
 * 聚合重算（DELETE + INSERT ... SELECT，天然幂等）→ COMMIT。任何一步失败
 * ROLLBACK 后把异常抛给调用方：ingest 路由按整批 500 处理，客户端可安全
 * 整批重试（重放结果等价：行不重复、计数不叠加）。
 */

import type { Pool } from 'pg';

import { PAYG_IDENTITY_PLACEHOLDER, type LedgerEvent } from '@jupiter/contracts';

import { deriveLedgerKind, recomputeAggregates, windowStartFor } from './aggregate.js';
import type { StartRecord } from './events.js';
import type { QueueItem } from './queue.js';

/** 聚合重算的受影响分组键：与聚合表主键维度一致。 */
export interface AffectedKey {
  identity_id: string;
  ledger_kind: string;
  /** ISO 8601 的窗口起点（UTC）。 */
  window_start: string;
  model: string;
}

/** 事务内单条查询的最小结果面：rowCount 供写入方判断，rows 供用量查询读取。 */
export interface TransactionQueryResult {
  rowCount: number | null;
  rows: unknown[];
}

/** 事务内查询面：PoolClient 与 fake client 都满足该结构。 */
export interface TransactionRunner {
  query: (sql: string, params?: unknown[]) => Promise<TransactionQueryResult>;
}

/** 聚合重算注入：在写入事务内、COMMIT 之前执行。 */
export type AggregateRecomputer = (runner: TransactionRunner, keys: AffectedKey[]) => Promise<void>;

/** 事务 client 的最小结构面（真实 PoolClient 与 fake client 都满足）。 */
interface PoolClientLike extends TransactionRunner {
  release: () => void;
  /** 监听连接意外终止（如数据库被杀）；避免 pg client error 无人接管变成 uncaught。 */
  on: (event: string, listener: (...args: unknown[]) => void) => void;
}

/** 聚合重算注入的选项面：缺省用 aggregate 模块真身（tasks 3.1 换桶参数）。 */
export interface PersistEventBatchOptions {
  recomputeAggregates?: AggregateRecomputer;
}

/**
 * channel3（官方 API PAYG 兜底）attempts 表身份列占位：正本已上移 contracts
 * （design 7.3），此处再导出维持既有导入面；占位不参与 identity 维度聚合。
 */
export { PAYG_IDENTITY_PLACEHOLDER } from '@jupiter/contracts';

/** 已挂过 error 监听的借出连接（pg Pool 复用同一 client 对象，防监听累积）。 */
const errorHookedClients = new WeakSet<object>();

/**
 * 单事务持久化一批事件（设计 D1：批量语义以单请求单事务为界）。
 *
 * batch 为空是 no-op。抛错前必然已 ROLLBACK，连接已归还；调用方按事务失败
 * 处理（HTTP 路由整批 500，writer 客户端退避重试）。
 */
export async function persistEventBatch(
  pool: Pool,
  batch: QueueItem[],
  options: PersistEventBatchOptions = {},
): Promise<void> {
  if (batch.length === 0) return;
  const recompute = options.recomputeAggregates ?? recomputeAggregates;
  const client = (await pool.connect()) as PoolClientLike;
  // 借出期间连接被对端杀掉时 pg 会在 client 上发 'error'：吞掉即可，
  // 在途查询已以异常收场，错误经调用方的 catch 进入计数/退避/整批 500。
  // 每个连接对象只挂一次（pg 会复用连接对象，重复挂会让监听无上限累积）。
  if (!errorHookedClients.has(client)) {
    client.on('error', () => {});
    errorHookedClients.add(client);
  }
  try {
    await client.query('BEGIN');
    const starts = batch.filter((item) => item.kind === 'start').map((item) => item.record as StartRecord);
    const ends = batch.filter((item) => item.kind === 'end').map((item) => item.record as LedgerEvent);
    if (starts.length > 0) {
      const { sql, params } = buildStartInsert(starts);
      await client.query(sql, params);
    }
    if (ends.length > 0) {
      const { sql, params } = buildEndInsert(ends);
      await client.query(sql, params);
    }
    const keys = deriveAffectedKeys(batch);
    if (keys.length > 0) {
      await recompute(client, keys);
    }
    await client.query('COMMIT');
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // 回滚失败不再掩盖原始异常：连接即将随 release 归还/销毁。
    }
    throw error;
  } finally {
    client.release();
  }
}

/**
 * start 记录 → 单条多 VALUES INSERT（重复开始幂等：命中 attempt_id 什么都不做）。
 * 同批出现同 (correlation_id, attempt_no) 的两行是安全的：DO NOTHING 没有
 * 「同一行被影响第二次」的 21000 限制（那是 DO UPDATE 专属），第二行只按冲突
 * 跳过，不需要去重（评审 3 复核结论）。
 */
export function buildStartInsert(records: StartRecord[]): { sql: string; params: unknown[] } {
  const columns = [
    'attempt_id',
    'correlation_id',
    'new_api_request_id',
    'caller_id',
    'model',
    'channel',
    'identity_id',
    'scope',
    'pod',
    'slot',
    'internal_session_id',
    'status',
    'switched_identity',
    'attempt_no',
    'received_at',
    'started_at',
    'window_reset_at',
  ] as const;
  const values: string[] = [];
  const params: unknown[] = [];
  records.forEach((record, index) => {
    const base = index * columns.length;
    values.push(`(${columns.map((_, i) => `$${base + i + 1}`).join(', ')})`);
    params.push(
      record.attempt_id,
      record.correlation_id,
      record.new_api_request_id ?? null,
      record.caller_id,
      record.model,
      record.channel,
      record.identity_id,
      record.scope,
      record.pod,
      record.slot,
      record.internal_session_id,
      'started',
      record.switched_identity,
      record.attempt_no,
      record.received_at,
      record.started_at ?? null,
      record.window_reset_at ?? null,
    );
  });
  const sql = `INSERT INTO attempts (${columns.join(', ')}) VALUES ${values.join(', ')} ON CONFLICT (correlation_id, attempt_no) DO NOTHING`;
  return { sql, params };
}

/**
 * ms 字段取整兜底（列是 integer）：生产方若送来浮点（如 performance.now()
 * 差值）原样入参会 22P02 整批 500，这里统一 round，null 保持 null。
 */
function roundMsOrNull(value: number | null | undefined): number | null {
  return value == null ? null : Math.round(value);
}

/**
 * 结束事件 → 单条多 VALUES INSERT，唯一仲裁键 (correlation_id, attempt_no)（见 Ruling-10）。
 * 同批先按该键去重、保留最后一条（评审 3）：单条 INSERT ... VALUES 多行 +
 * ON CONFLICT DO UPDATE 命中同一行两次时 PG 抛 21000（cardinality_violation），
 * 整批确定性失败并随重试反复发生。保留最后一条与逐行 DO UPDATE 的顺序覆盖
 * 语义一致：最终状态 = 最晚的终态事件。
 */
export function buildEndInsert(events: LedgerEvent[]): { sql: string; params: unknown[] } {
  const deduped = new Map<string, LedgerEvent>();
  for (const event of events) {
    deduped.set(`${event.correlation.correlation_id}\n${event.result.attempt_no}`, event);
  }
  const uniqueEvents = [...deduped.values()];
  const columns = [
    'attempt_id',
    'correlation_id',
    'new_api_request_id',
    'caller_id',
    'model',
    'channel',
    'identity_id',
    'scope',
    'pod',
    'slot',
    'internal_session_id',
    'status',
    'error_class',
    'switched_identity',
    'attempt_no',
    'first_chunk_ms',
    'total_ms',
    'query_count',
    'prompt_tokens',
    'candidates_tokens',
    'thoughts_tokens',
    'cached_tokens',
    'total_tokens',
    'quotatype',
    'received_at',
    'started_at',
    'finished_at',
    'window_reset_at',
  ] as const;
  const values: string[] = [];
  const params: unknown[] = [];
  uniqueEvents.forEach((event, index) => {
    const base = index * columns.length;
    values.push(`(${columns.map((_, i) => `$${base + i + 1}`).join(', ')})`);
    const isChannel1 = event.channel === 'channel1';
    // channel3（PAYG 兜底）没有坐席字段组：NOT NULL 身份列写稳定占位
    // （design 7.3），scope 记官方 provider，来源真身在 origin 组。
    const seat = {
      identity_id: event.channel === 'channel3' ? PAYG_IDENTITY_PLACEHOLDER : event.seat.identity_id,
      scope: event.channel === 'channel3' ? event.origin.provider : event.seat.scope,
      pod: event.channel === 'channel3' ? null : event.seat.pod,
      slot: event.channel === 'channel3' ? null : event.seat.slot,
      internal_session_id:
        event.channel === 'channel3' ? PAYG_IDENTITY_PLACEHOLDER : event.seat.internal_session_id,
    };
    // usage 是「完整用量 | 缺失标记」联合（contracts ledger-event）：缺失形态
    // 不落任何 token/quotatype 数值（NULL，不写零值冒充），通道一只有 query_count=1。
    const usageFull = !isChannel1 && 'prompt_tokens' in event.usage ? event.usage : undefined;
    params.push(
      event.correlation.attempt_id ?? null,
      event.correlation.correlation_id,
      event.correlation.new_api_request_id ?? null,
      event.correlation.caller_id,
      event.correlation.model,
      event.channel,
      seat.identity_id,
      seat.scope,
      seat.pod,
      seat.slot,
      seat.internal_session_id,
      event.result.status,
      event.result.error_class,
      event.result.switched_identity,
      event.result.attempt_no,
      roundMsOrNull(event.result.first_chunk_ms),
      roundMsOrNull(event.result.total_ms),
      isChannel1 ? 1 : null,
      usageFull?.prompt_tokens ?? null,
      usageFull?.candidates_tokens ?? null,
      usageFull?.thoughts_tokens ?? null,
      usageFull?.cached_tokens ?? null,
      usageFull?.total_tokens ?? null,
      usageFull?.quotatype ?? null,
      event.time.received_at,
      event.time.started_at,
      event.time.finished_at,
      event.time.window_reset_at,
    );
  });
  const updateColumns = [
    'new_api_request_id',
    'status',
    'error_class',
    'switched_identity',
    'first_chunk_ms',
    'total_ms',
    'query_count',
    'prompt_tokens',
    'candidates_tokens',
    'thoughts_tokens',
    'cached_tokens',
    'total_tokens',
    'quotatype',
    'started_at',
    'finished_at',
    'window_reset_at',
  ];
  const updateSet = updateColumns.map((column) => `${column} = EXCLUDED.${column}`).join(', ');
  const sql =
    `INSERT INTO attempts (${columns.join(', ')}) VALUES ${values.join(', ')} ` +
    `ON CONFLICT (correlation_id, attempt_no) DO UPDATE SET ${updateSet}`;
  return { sql, params };
}

/** 从一批待写事件推导受影响聚合分组（去重后交给注入点）。 */
export function deriveAffectedKeys(batch: QueueItem[]): AffectedKey[] {
  const keys = new Map<string, AffectedKey>();
  for (const item of batch) {
    if (item.kind === 'start') {
      const record = item.record as StartRecord;
      // channel3 没有开始项（PAYG 只写终态事件）；防御性跳过，不进 identity 聚合。
      if (record.channel === 'channel3') continue;
      const kind = deriveLedgerKind(record.channel, record.model);
      const windowAt = record.started_at ?? record.received_at;
      addKey(keys, {
        identity_id: record.identity_id,
        ledger_kind: kind,
        window_start: windowStartFor(kind === 'functional' ? 'daily' : kind, new Date(windowAt)).toISOString(),
        model: record.model,
      });
      continue;
    }
    const event = item.record as LedgerEvent;
    // channel3（PAYG 兜底）不进 identity 维度聚合：身份列是占位，按 policy 维度
    // 的聚合与对账归 complete-ledger-pipeline 对齐（design 7.3 跨 change 点）。
    if (event.channel === 'channel3') continue;
    const kind = deriveLedgerKind(event.channel, event.correlation.model);
    addKey(keys, {
      identity_id: event.seat.identity_id,
      ledger_kind: kind,
      window_start: windowStartFor(kind === 'functional' ? 'daily' : kind, new Date(event.time.finished_at)).toISOString(),
      model: event.correlation.model,
    });
  }
  return [...keys.values()];
}

function addKey(keys: Map<string, AffectedKey>, key: AffectedKey): void {
  keys.set(JSON.stringify(key), key);
}
