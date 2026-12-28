/**
 * 台账批量事件写入路由（complete-ledger-pipeline tasks 1.6 / design.md D1、D3、D4）。
 *
 * POST /ledger/v1/attempts/events：内部服务间写入端点（requireWriter 守卫）。
 * 语义分层：
 * - 信封级校验（body 是对象、events 非空数组、条数 ≤ LEDGER_INGEST_MAX_BATCH）
 *   失败 → 400 invalid_parameter，不写库；
 * - 条目级逐条 safeParse（contracts ledgerIngestItemSchema 正本）：非法条目进
 *   rejected[]（index、可选 attempt_id、field_paths 只含字段路径不含字段值），
 *   合法条目单事务批量落库（pg-sink persistEventBatch）；
 * - 同批 start/finish 按 start 先于 finish 排序（D3，避免同键多 VALUES 内部冲突）；
 * - 存储事务失败 → 整批 500 internal_error 且不部分提交，客户端可安全整批重试；
 * - 全部条目被拒仍是 200 + accepted:0（批内部分失败不是请求级错误，客户端
 *   只对 5xx/网络错误重试）。
 *
 * 幂等：attempt_id 主键 + (correlation_id, attempt_no) 唯一约束（D3）。
 * attempt_id 缺省时服务端生成补齐；常规生产方（HTTP writer）总是随事件携带
 * 固定 attempt_id，重试重放因此等价。
 */

import { classifyLedgerErrorClass, ledgerIngestItemSchema } from '@jupiter/contracts';
import type {
  AttemptStartItem,
  Channel1FinishItem,
  Channel2FinishItem,
  Channel3FinishItem,
  LedgerEvent,
  LedgerIngestItem,
} from '@jupiter/contracts';
import { generateAttemptId, persistEventBatch, toFieldPaths } from '@jupiter/ledger-client';
import type { QueueItem } from '@jupiter/ledger-client';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';

import { requireWriter } from '../auth.js';
import type { LedgerConfig } from '../config.js';
import { AppError } from '../errors.js';
import type { LedgerMetrics } from '../metrics.js';
import type { StartRecord } from '@jupiter/ledger-client';

export interface IngestDeps {
  config: LedgerConfig;
  pool: Pool;
  /** 写计数与词表漂移信号面（tasks 2.6）：成功按 accepted 行数、失败按批次累加。 */
  metrics: LedgerMetrics;
}

/** ingest 响应的逐条拒绝项：field_paths 只含字段路径，绝不含字段值。 */
interface RejectedEntry {
  index: number;
  attempt_id?: string;
  field_paths: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * 从被拒条目原文提取 attempt_id（仅用于 rejected[] 回显；attempt_id 是
 * 标识符不是敏感值）。开始项在顶层，终态项在 correlation 组内。
 */
function rawAttemptId(raw: unknown): string | undefined {
  if (!isRecord(raw)) return undefined;
  if (typeof raw.attempt_id === 'string' && raw.attempt_id.length > 0) return raw.attempt_id;
  if (isRecord(raw.correlation) && typeof raw.correlation.attempt_id === 'string' && raw.correlation.attempt_id.length > 0) {
    return raw.correlation.attempt_id;
  }
  return undefined;
}

/** 开始项 → 写入端 StartRecord：attempt_id 缺省生成，可选时间缺省 null。 */
function startItemToRecord(item: AttemptStartItem): StartRecord {
  return {
    attempt_id: item.attempt_id ?? generateAttemptId(),
    channel: item.channel,
    caller_id: item.caller_id,
    correlation_id: item.correlation_id,
    new_api_request_id: item.new_api_request_id,
    model: item.model,
    identity_id: item.identity_id,
    scope: item.scope,
    pod: item.pod,
    slot: item.slot,
    internal_session_id: item.internal_session_id,
    switched_identity: item.switched_identity,
    attempt_no: item.attempt_no,
    received_at: item.received_at,
    started_at: item.started_at ?? null,
    window_reset_at: item.window_reset_at ?? null,
  };
}

/**
 * 终态项 → contracts 台账事件：attempt_id 缺省生成补齐（D3 重放等价的前提）。
 * channel3（PAYG 兜底，add-payg-fallback-guard）无 seat 组、以 origin 组与
 * family/fallback 常量字段直传；ingest 不产生其开始项，故只处理终态。
 */
function finishItemToEvent(item: Channel1FinishItem | Channel2FinishItem | Channel3FinishItem): LedgerEvent {
  const correlation = item.correlation.attempt_id === undefined
    ? { ...item.correlation, attempt_id: generateAttemptId() }
    : item.correlation;
  if (item.channel === 'channel3') {
    return { channel: 'channel3', family: item.family, fallback: item.fallback, correlation, origin: item.origin, result: item.result, time: item.time, usage: item.usage };
  }
  const base = {
    correlation,
    seat: item.seat,
    result: item.result,
    time: item.time,
  };
  if (item.channel === 'channel1') {
    return { channel: 'channel1', ...base, usage: item.usage };
  }
  return { channel: 'channel2', ...base, usage: item.usage };
}

/** 校验通过的条目 → 持久化队列项：start 在前、finish 在后（各自保持批内顺序）。 */
function itemsToQueueItems(valid: LedgerIngestItem[]): QueueItem[] {
  const starts: QueueItem[] = [];
  const ends: QueueItem[] = [];
  for (const item of valid) {
    if (item.event_kind === 'attempt_start') {
      starts.push({ kind: 'start', record: startItemToRecord(item) });
    } else {
      ends.push({ kind: 'end', record: finishItemToEvent(item) });
    }
  }
  return [...starts, ...ends];
}

/** 注册台账批量写入路由。 */
export function registerIngestRoutes(app: FastifyInstance, deps: IngestDeps): void {
  const preHandler = requireWriter(deps.config);

  app.post('/ledger/v1/attempts/events', { preHandler }, async (request: FastifyRequest) => {
    const body: unknown = request.body;

    // 信封级校验（D4 第 1 步）：任何失败 400 invalid_parameter，不写库。
    if (!isRecord(body) || !Array.isArray(body.events)) {
      throw new AppError('body must be a JSON object with an events array', {
        code: 'invalid_parameter',
      });
    }
    if (body.events.length === 0) {
      throw new AppError('events must be a non-empty array', { code: 'invalid_parameter' });
    }
    if (body.events.length > deps.config.ingestMaxBatch) {
      throw new AppError('events exceeds the maximum batch size (LEDGER_INGEST_MAX_BATCH)', {
        code: 'invalid_parameter',
      });
    }

    // 条目级逐条 safeParse（D4 第 2 步）：坏条目隔离，不拖累同批合法条目。
    // 词表漂移统计（tasks 2.6）：终态事件 error_class 非空但未命中分类词表
    // （classifyLedgerErrorClass → unclassified）的条数，落库成功后进计数。
    const rejected: RejectedEntry[] = [];
    const valid: LedgerIngestItem[] = [];
    let unclassifiedErrorClass = 0;
    for (const [index, raw] of body.events.entries()) {
      const parsed = ledgerIngestItemSchema.safeParse(raw);
      if (parsed.success) {
        valid.push(parsed.data);
        if (
          parsed.data.event_kind === 'attempt_finish' &&
          parsed.data.result.error_class !== null &&
          classifyLedgerErrorClass(parsed.data.result.error_class) === 'unclassified'
        ) {
          unclassifiedErrorClass += 1;
        }
        continue;
      }
      const attemptId = rawAttemptId(raw);
      rejected.push({
        index,
        attempt_id: attemptId,
        field_paths: toFieldPaths(parsed.error),
      });
    }

    if (valid.length > 0) {
      // 单事务批量落库（D4 第 3 步）：失败整批 500 且不部分提交，异常交给
      // app.ts 统一错误处理器渲染 internal_error；写计数先于重抛累加（tasks 2.6）。
      try {
        await persistEventBatch(deps.pool, itemsToQueueItems(valid));
      } catch (error) {
        deps.metrics.incWriteFailures(1);
        throw error;
      }
      deps.metrics.incWriteSuccess(valid.length);
      deps.metrics.incUnclassifiedErrorClass(unclassifiedErrorClass);
    }

    // 全拒也是 200 + accepted:0（D4 第 4 步）。
    return { accepted: valid.length, rejected };
  });
}
