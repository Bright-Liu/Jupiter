/**
 * LedgerEventWriter（HTTP 生产客户端）单测（complete-ledger-pipeline tasks 2.2、2.3 / design.md D13）。
 *
 * fake fetch + 真实定时器（退避与间隔用毫秒级小值），不触网：
 * - 坏记录隔离：start/end 校验失败走死信计数与字段路径回调，不入队、不卡队头；
 * - 批量发送：信封 event_kind 判别、Bearer 头、attempt_id 固定（重放等价前提）；
 * - 5xx 退避重试后成功；重试预算耗尽按策略牺牲最旧 end 项；
 * - 服务端 rejected[] 计死信（writeRejected），不重试；
 * - close() 有界排空：队列空立即返回、多批循环排空至 pending=0、
 *   端点持续故障时限内有界退出并计 writeCloseRemaining；
 * - 降级路径：enabled=false 或 endpoint 缺省为空实现，构造期不抛错、不触网。
 */

import { describe, expect, it, vi } from 'vitest';

import { LedgerEventWriter, type WriterCounters } from '../../src/http-writer.js';

interface FetchCall {
  url: string;
  init: RequestInit;
}

function okResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}

function errorResponse(status: number): Response {
  return new Response('{"error":{"message":"boom"}}', { status });
}

function createWriter(options: Record<string, unknown>, fetchImpl: (url: string, init: RequestInit) => Promise<Response>) {
  const calls: FetchCall[] = [];
  const writer = new LedgerEventWriter({
    endpoint: 'http://seat-ledger:3100',
    token: 'unit-writer-token',
    flushIntervalMs: 0,
    baseBackoffMs: 1,
    httpTimeoutMs: 500,
    closeDrainTimeoutMs: 2_000,
    fetchImpl: (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return fetchImpl(url, init);
    },
    ...options,
  }) as LedgerEventWriter & { options: Record<string, unknown> };
  return { writer, calls };
}

const START_INPUT = {
  channel: 'channel1' as const,
  caller_id: 'newapi-jiujiang',
  correlation_id: 'req_writersmoke1',
  model: 'gemini-3.8-flash',
  identity_id: 'agy-pool-001',
  scope: 'min-test-0716',
  pod: 'pod-1',
  slot: 2,
  internal_session_id: 'acp-sess-0001',
  switched_identity: false,
  attempt_no: 1,
  received_at: '2026-12-28T08:00:00Z',
  started_at: '2026-12-28T08:00:00Z',
};

const FINISH_EVENT = {
  channel: 'channel2' as const,
  correlation: {
    caller_id: 'newapi-jiujiang',
    correlation_id: 'req_writersmoke1',
    model: 'agy-gemini-4-carbon',
  },
  seat: {
    identity_id: 'agy-pool-001',
    scope: 'min-test-0716',
    pod: 'pod-1',
    slot: 2,
    internal_session_id: 'acp-sess-0001',
  },
  result: {
    status: 'success' as const,
    error_class: null,
    switched_identity: false,
    attempt_no: 1,
    first_chunk_ms: 386,
    total_ms: 5210,
  },
  time: {
    received_at: '2026-12-28T08:00:00Z',
    started_at: '2026-12-28T08:00:00Z',
    finished_at: '2026-12-28T08:00:05Z',
    window_reset_at: null,
  },
  usage: {
    prompt_tokens: 100,
    candidates_tokens: 50,
    thoughts_tokens: 20,
    cached_tokens: 10,
    total_tokens: 180,
    quotatype: 'gemini',
  },
};

function countersOf(writer: LedgerEventWriter): WriterCounters {
  return writer.getCounters();
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('坏记录隔离（tasks 2.2）', () => {
  it('坏 start 记录：不入队、死信计数与字段路径回调，后续好记录照常', async () => {
    const deadLetters: Array<{ kind: string; field_paths: string[] }> = [];
    const { writer, calls } = createWriter(
      { onDeadLetter: (info) => deadLetters.push(info) },
      () => Promise.resolve(okResponse({ accepted: 1, rejected: [] })),
    );
    const rejected = writer.appendStart({ ...START_INPUT, correlation_id: 'bad' } as typeof START_INPUT);
    expect(rejected).toBeNull();
    expect(writer.pending).toBe(0);

    const record = writer.appendStart(START_INPUT);
    expect(record).not.toBeNull();
    expect(writer.pending).toBe(1);
    await writer.flush();

    expect(countersOf(writer).writeDeadLetter).toBe(1);
    expect(deadLetters.length).toBe(1);
    expect(deadLetters[0]?.kind).toBe('start');
    expect(deadLetters[0]?.field_paths).toContain('correlation_id');
    // 好记录照常发送：一次 POST、事件数 1。
    expect(calls.length).toBe(1);
  });

  it('坏 end 事件（未知键 / 禁存键）：死信隔离不入队', async () => {
    const deadLetters: Array<{ kind: string; field_paths: string[] }> = [];
    const { writer } = createWriter(
      { onDeadLetter: (info) => deadLetters.push(info) },
      () => Promise.resolve(okResponse({ accepted: 0, rejected: [] })),
    );
    const bad = { ...FINISH_EVENT, usage: { status: 'missing', reason: 'not_a_reason' } };
    expect(writer.appendEnd(bad)).toBe(false);
    expect(writer.pending).toBe(0);
    expect(countersOf(writer).writeDeadLetter).toBe(1);
    // usage 是「完整|缺失」联合：reason 非法时整组判失败，字段路径为 usage。
    expect(JSON.stringify(deadLetters[0]?.field_paths)).toContain('usage');
  });
});

describe('批量发送（tasks 2.1 客户端面）', () => {
  it('start/finish 混批：信封 event_kind 判别、Bearer 头、attempt_id 随事件固定', async () => {
    const { writer, calls } = createWriter({}, () => Promise.resolve(okResponse({ accepted: 2, rejected: [] })));
    const record = writer.appendStart(START_INPUT);
    writer.appendEnd({ ...FINISH_EVENT, correlation: { ...FINISH_EVENT.correlation, attempt_id: record?.attempt_id } });
    await writer.flush();

    expect(calls.length).toBe(1);
    const call = calls[0];
    expect(call?.url).toBe('http://seat-ledger:3100/ledger/v1/attempts/events');
    expect((call?.init.headers as Record<string, string>).authorization).toBe('Bearer unit-writer-token');
    const body = JSON.parse(String(call?.init.body)) as { events: Array<{ event_kind: string; attempt_id?: string }> };
    expect(body.events.length).toBe(2);
    expect(body.events[0]?.event_kind).toBe('attempt_start');
    expect(body.events[0]?.attempt_id).toBe(record?.attempt_id);
    expect(body.events[1]?.event_kind).toBe('attempt_finish');
    expect(countersOf(writer).writeSuccess).toBe(2);
    expect(writer.pending).toBe(0);
  });

  it('endpoint 尾斜杠不产生双斜杠 URL', async () => {
    const { writer, calls } = createWriter({ endpoint: 'http://seat-ledger:3100/' }, () => Promise.resolve(okResponse({ accepted: 1, rejected: [] })));
    writer.appendStart(START_INPUT);
    await writer.flush();
    expect(calls[0]?.url).toBe('http://seat-ledger:3100/ledger/v1/attempts/events');
  });

  it('服务端 rejected[] 计 writeRejected 且不重试', async () => {
    const { writer, calls } = createWriter({}, () => Promise.resolve(okResponse({ accepted: 1, rejected: [{ index: 1, field_paths: ['x'] }] })));
    writer.appendStart(START_INPUT);
    writer.appendStart({ ...START_INPUT, attempt_no: 2, correlation_id: 'req_writersmoke2' });
    await writer.flush();
    expect(calls.length).toBe(1);
    expect(countersOf(writer).writeRejected).toBe(1);
    expect(countersOf(writer).writeSuccess).toBe(2);
  });
});

describe('确定性 4xx 死信不重试（D4：只对 5xx/网络错误重试，评审修复）', () => {
  it('401 整批死信：不回队、不退避、计 writeRejected，第二次 flush 不再发送', async () => {
    const errors: unknown[] = [];
    const { writer, calls } = createWriter(
      { onError: (error: unknown) => errors.push(error) },
      () => Promise.resolve(errorResponse(401)),
    );
    writer.appendStart(START_INPUT);
    await writer.flush();
    const counters = countersOf(writer);
    expect(counters.writeRejected).toBe(1);
    expect(counters.writeFailure).toBe(0);
    expect(counters.writeDropped).toBe(0);
    expect(writer.pending).toBe(0);
    expect(calls.length).toBe(1);
    // 无退避定时器：再 flush 也不会二次发送（队列已空）。
    await writer.flush();
    await sleep(30);
    expect(calls.length).toBe(1);
    expect(errors.some((error) => error instanceof Error && /HTTP 401/.test(error.message))).toBe(true);
  });

  it('413 体积超限同口径死信，不拖退避预算', async () => {
    const { writer, calls } = createWriter({ baseBackoffMs: 2 }, () => Promise.resolve(errorResponse(413)));
    writer.appendEnd(FINISH_EVENT);
    await writer.flush();
    await sleep(40);
    expect(countersOf(writer).writeRejected).toBe(1);
    expect(countersOf(writer).retries).toBe(0);
    expect(calls.length).toBe(1);
  });
});

describe('5xx 退避重试（tasks 2.2）', () => {  it('首次 500、退避后重试成功', async () => {
    let attempt = 0;
    const { writer } = createWriter({ baseBackoffMs: 2 }, () => {
      attempt += 1;
      return attempt === 1 ? Promise.resolve(errorResponse(500)) : Promise.resolve(okResponse({ accepted: 1, rejected: [] }));
    });
    writer.appendStart(START_INPUT);
    await writer.flush();
    expect(countersOf(writer).writeFailure).toBe(1);
    // 退避重试由 timer 触发；baseBackoffMs=2ms，等一小段。
    await sleep(30);
    const counters = countersOf(writer);
    expect(counters.writeSuccess).toBe(1);
    expect(counters.writeDropped).toBe(0);
  });

  it('重试预算耗尽：牺牲最旧 end 项并计丢弃', async () => {
    const droppedKinds: string[] = [];
    const { writer } = createWriter(
      { baseBackoffMs: 2, maxRetries: 1, onDropped: (kind) => droppedKinds.push(kind) },
      () => Promise.resolve(errorResponse(503)),
    );
    writer.appendStart(START_INPUT);
    writer.appendEnd(FINISH_EVENT);
    await writer.flush();
    // 第 1 次失败 → retries=1 ≤ maxRetries，安排退避；第 2 次失败 → retries=2 > 1 → 牺牲一项。
    await sleep(60);
    const counters = countersOf(writer);
    expect(counters.writeDropped).toBeGreaterThanOrEqual(1);
    expect(droppedKinds).toContain('end');
  }, 5_000);
});

describe('close() 有界排空（tasks 2.2 / design.md D5）', () => {
  it('队列空：立即返回、零剩余', async () => {
    const { writer } = createWriter({}, () => Promise.resolve(okResponse({ accepted: 0, rejected: [] })));
    await writer.close();
    expect(countersOf(writer).writeCloseRemaining).toBe(0);
    expect(writer.pending).toBe(0);
  });

  it('多批循环排空：batchSize=1、三条事件、三批 POST 至 pending=0', async () => {
    const { writer, calls } = createWriter({ batchSize: 1 }, () => Promise.resolve(okResponse({ accepted: 1, rejected: [] })));
    writer.appendStart(START_INPUT);
    writer.appendStart({ ...START_INPUT, attempt_no: 2, correlation_id: 'req_writersmoke2' });
    writer.appendStart({ ...START_INPUT, attempt_no: 3, correlation_id: 'req_writersmoke3' });
    await writer.flush(); // 第一批
    await writer.close(); // 剩余两批循环排空
    expect(calls.length).toBe(3);
    expect(writer.pending).toBe(0);
    expect(countersOf(writer).writeCloseRemaining).toBe(0);
    // close 后不再发送：flush 为 no-op。
    await writer.flush();
    expect(calls.length).toBe(3);
  });

  it('端点持续故障：时限内有界退出，剩余计入 writeCloseRemaining，错误回调不含事件内容', async () => {
    const errors: unknown[] = [];
    const { writer } = createWriter(
      {
        batchSize: 1,
        closeDrainTimeoutMs: 60,
        onError: (error) => errors.push(error),
      },
      () => Promise.resolve(errorResponse(500)),
    );
    writer.appendStart(START_INPUT);
    writer.appendStart({ ...START_INPUT, attempt_no: 2, correlation_id: 'req_writersmoke2' });
    writer.appendStart({ ...START_INPUT, attempt_no: 3, correlation_id: 'req_writersmoke3' });
    const startedAt = Date.now();
    await writer.close();
    const elapsed = Date.now() - startedAt;
    expect(elapsed).toBeLessThan(2_000);
    const counters = countersOf(writer);
    expect(counters.writeCloseRemaining).toBeGreaterThan(0);
    expect(writer.pending).toBe(counters.writeCloseRemaining);
    const hasRemainingMessage = errors.some(
      (error) => error instanceof Error && error.message.includes('not drained') && !error.message.includes('correlation'),
    );
    expect(hasRemainingMessage).toBe(true);
    for (const error of errors) {
      expect(String(error)).not.toContain('agy-pool-001');
    }
  });
});

describe('降级路径（tasks 2.3）', () => {
  it('enabled=false：appendStart 返回记录、不触网、close/flush no-op', async () => {
    const calls: FetchCall[] = [];
    const fetchImpl = vi.fn((_url: string, init: RequestInit) => {
      calls.push({ url: _url, init });
      return Promise.resolve(okResponse({ accepted: 0, rejected: [] }));
    });
    const writer = new LedgerEventWriter({
      endpoint: 'http://seat-ledger:3100',
      enabled: false,
      fetchImpl: fetchImpl as typeof fetch,
    });
    const record = writer.appendStart(START_INPUT);
    expect(record).not.toBeNull();
    expect(writer.pending).toBe(0);
    await writer.flush();
    await writer.close();
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(calls.length).toBe(0);
  });

  it('endpoint 缺省：空实现、构造期不抛错', async () => {
    const writer = new LedgerEventWriter({ token: 'unit-writer-token' });
    expect(writer.appendStart(START_INPUT)).not.toBeNull();
    expect(writer.appendEnd(FINISH_EVENT)).toBe(true);
    await writer.flush();
    await writer.close();
    expect(countersOf(writer).writeSuccess).toBe(0);
  });
});
