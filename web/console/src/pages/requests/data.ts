import type { Channel1LedgerEvent, Channel2LedgerEvent, LedgerEvent } from '@jupiter/contracts';

import { registerRequestsMockDataset } from '../../api/index.js';

/**
 * 请求监控页 fixtures。
 *
 * 请求级明细使用 contracts 台账事件：一次上游尝试一条事件，
 * 换号另记一条且 attempt_no 递增、switched_identity 标记换过身份。
 * 响应载荷不入库（contracts 禁存字段），fixtures 不存载荷文本。
 * requests:attempts 数据集由这批事件派生（registerRequestsMockDataset），
 * 页面取数走数据集（RequestsPage → useDataset），没有整页 loader。
 */

const ch2 = (o: {
  correlation_id: string;
  caller_id: string;
  model: string;
  identity_id: string;
  pod: string;
  slot: number;
  internal_session_id: string;
  status: 'success' | 'failed';
  error_class: string | null;
  switched_identity: boolean;
  attempt_no: number;
  first_chunk_ms: number | null;
  total_ms: number | null;
  usage?: Partial<Channel2LedgerEvent['usage']>;
  startedAt: string;
  finishedAt: string;
}): Channel2LedgerEvent => ({
  channel: 'channel2',
  correlation: { caller_id: o.caller_id, correlation_id: o.correlation_id, model: o.model },
  seat: {
    identity_id: o.identity_id,
    scope: 'jupiter-ge-pool',
    pod: o.pod,
    slot: o.slot,
    internal_session_id: o.internal_session_id,
  },
  result: {
    status: o.status,
    error_class: o.error_class,
    switched_identity: o.switched_identity,
    attempt_no: o.attempt_no,
    first_chunk_ms: o.first_chunk_ms,
    total_ms: o.total_ms,
  },
  time: {
    received_at: o.startedAt,
    started_at: o.startedAt,
    finished_at: o.finishedAt,
    window_reset_at: '2026-12-29T09:14:00.000+08:00',
  },
  usage: {
    prompt_tokens: 0,
    candidates_tokens: 0,
    thoughts_tokens: 0,
    cached_tokens: 0,
    total_tokens: 0,
    quotatype: 'seat-included',
    ...o.usage,
  },
});

const ch1 = (o: {
  correlation_id: string;
  caller_id: string;
  model: string;
  status: 'success' | 'failed';
  error_class: string | null;
  first_chunk_ms: number | null;
  total_ms: number | null;
  finishedAt: string;
}): Channel1LedgerEvent => ({
  channel: 'channel1',
  correlation: { caller_id: o.caller_id, correlation_id: o.correlation_id, model: o.model },
  seat: {
    identity_id: 'ge-user-pool-014',
    scope: 'jupiter-assistant-pool',
    pod: null,
    slot: null,
    internal_session_id: 'ge-sess-c5d8',
  },
  result: {
    status: o.status,
    error_class: o.error_class,
    switched_identity: false,
    attempt_no: 1,
    first_chunk_ms: o.first_chunk_ms,
    total_ms: o.total_ms,
  },
  time: {
    received_at: o.finishedAt,
    started_at: o.finishedAt,
    finished_at: o.finishedAt,
    window_reset_at: null,
  },
  usage: { query_count: 1 },
});

/** 请求监控事件 fixtures：contracts 台账事件数组，派生 requests:attempts 数据集的行。 */
export const REQUESTS: { attempts: LedgerEvent[] } = {
  attempts: [
    ch2({
      correlation_id: 'req-7f3a1c2d9e4b', caller_id: 'caller-jiujiang', model: 'agy-gemini-4-carbon',
      identity_id: 'seat-0187', pod: 'seat-agent-7c9f', slot: 3, internal_session_id: 'acp-sess-8f3a',
      status: 'success', error_class: null, switched_identity: false, attempt_no: 1,
      first_chunk_ms: 1800, total_ms: 42000,
      usage: { prompt_tokens: 18204, candidates_tokens: 1372, thoughts_tokens: 412, cached_tokens: 12935, total_tokens: 19576 },
      startedAt: '2026-12-22T14:02:11.102+08:00', finishedAt: '2026-12-22T14:02:53.000+08:00',
    }),
    // 同一关联 ID 两次尝试：先 429 限速，换号成功（原型 req-2c91 链）。
    ch2({
      correlation_id: 'req-2c91ab34de56', caller_id: 'caller-research', model: 'agy-gemini-4-hydrogen',
      identity_id: 'seat-0234', pod: 'seat-agent-7m4x', slot: 9, internal_session_id: 'acp-sess-2c91a',
      status: 'failed', error_class: 'RATE_LIMIT_EXCEEDED', switched_identity: false, attempt_no: 1,
      first_chunk_ms: null, total_ms: 3128,
      startedAt: '2026-12-22T14:01:47.102+08:00', finishedAt: '2026-12-22T14:01:50.230+08:00',
    }),
    ch2({
      correlation_id: 'req-2c91ab34de56', caller_id: 'caller-research', model: 'agy-gemini-4-hydrogen',
      identity_id: 'seat-0211', pod: 'seat-agent-7d2k', slot: 1, internal_session_id: 'acp-sess-2c91b',
      status: 'success', error_class: null, switched_identity: true, attempt_no: 2,
      first_chunk_ms: 3100, total_ms: 35580,
      usage: { prompt_tokens: 9410, candidates_tokens: 866, thoughts_tokens: 203, cached_tokens: 6022, total_tokens: 10276 },
      startedAt: '2026-12-22T14:01:50.310+08:00', finishedAt: '2026-12-22T14:02:25.890+08:00',
    }),
    ch1({
      correlation_id: 'req-a1b2c3d4e5f6', caller_id: 'caller-jiujiang', model: 'ge-assistant-carbon',
      status: 'success', error_class: null, first_chunk_ms: 900, total_ms: 6000,
      finishedAt: '2026-12-22T13:58:09.000+08:00',
    }),
    ch2({
      correlation_id: 'req-9d4e12ab78cd', caller_id: 'caller-jiujiang', model: 'agy-gemini-4-carbon',
      identity_id: 'seat-0203', pod: 'seat-agent-7c9f', slot: 7, internal_session_id: 'acp-sess-9d4e',
      status: 'failed', error_class: 'RESOURCE_EXHAUSTED', switched_identity: true, attempt_no: 1,
      first_chunk_ms: null, total_ms: 400,
      usage: { prompt_tokens: 42880, candidates_tokens: 3204, thoughts_tokens: 1105, cached_tokens: 35590, total_tokens: 46084, quotatype: 'PAYG' },
      startedAt: '2026-12-22T13:55:29.000+08:00', finishedAt: '2026-12-22T13:55:29.400+08:00',
    }),
    ch2({
      correlation_id: 'req-5c6df19e23aa', caller_id: 'caller-research', model: 'agy-gemini-4-carbon',
      identity_id: 'seat-0240', pod: 'seat-agent-7m4x', slot: 11, internal_session_id: 'acp-sess-5c6d',
      status: 'failed', error_class: 'upstream_5xx', switched_identity: false, attempt_no: 1,
      first_chunk_ms: null, total_ms: 12000,
      startedAt: '2026-12-22T13:52:10.000+08:00', finishedAt: '2026-12-22T13:52:22.000+08:00',
    }),
    ch2({
      correlation_id: 'req-3e8f6547bc21', caller_id: 'caller-research', model: 'agy-gemini-4-carbon',
      identity_id: 'seat-0219', pod: 'seat-agent-7d2k', slot: 5, internal_session_id: 'acp-sess-3e8f',
      status: 'failed', error_class: 'model_not_allowed', switched_identity: false, attempt_no: 1,
      first_chunk_ms: null, total_ms: 200,
      startedAt: '2026-12-22T13:49:33.000+08:00', finishedAt: '2026-12-22T13:49:33.200+08:00',
    }),
  ],
};

// requests:attempts 数据集注册：由同一批 contracts 事件派生，语义见 api/ledger-mock.ts。
registerRequestsMockDataset(REQUESTS.attempts);
