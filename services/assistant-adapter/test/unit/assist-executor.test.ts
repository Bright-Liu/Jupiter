/**
 * 执行编排单元测试（Task 8 Step 1 / Step 4）。
 *
 * 断言口径来自 task-8-brief.md 与 task-8-rulings.md：
 * - 成功（流式）：sseHeader 首帧 → 逐事件 text/thought 帧 → finish chunk（stop）
 *   → doneFrame → end；onLedger 记 success，observeAttempt 同步调用；
 * - 成功（非流式）：收集全部 text 为一个 chunk（thought 进 reasoning_content）
 *   + finish chunk + end；
 * - 取消：外部 abort 后上游收到 aborted signal，产出 end（无 chunk/error），
 *   onLedger 记 cancelled，release(lease,'cancelled') 恰一次；
 * - 断流（输出前）：maxRetries=1 下第二次尝试 attemptId 不同、attemptNo=2、
 *   switchedIdentity=false，最终成功；
 * - 断流（输出后）：缓冲内容以 chunk 下发 → error（retryable=true）→ end，
 *   无第二次尝试，onLedger 记 failed。
 */
import { describe, expect, it } from 'vitest';

import type { AdapterConfig } from '../../src/config.js';
import { AdapterError } from '../../src/errors.js';
import { createFakeSelector, type FakeSelector } from '../../src/identity/fake.js';
import type { IdentityLease } from '../../src/identity/types.js';
import { doneFrame, sseHeader } from '../../src/protocol/openai-response.js';
import { StaticTokenCredentialProvider } from '../../src/upstream/credentials.js';
import {
  executeAssist,
  type AttemptLedgerDraft,
  type AttemptLedgerEvent,
  type AttemptMetrics,
  type ExecuteDeps,
  type ExecuteInput,
  type ExecutorEvent,
} from '../../src/executor/assist-executor.js';

/** 测试用配置：与上游客户端测试同款；maxRetries 由用例覆写。 */
function testConfig(overrides?: Partial<AdapterConfig>): AdapterConfig {
  return {
    port: 0,
    projectId: 'proj-1',
    location: 'global',
    appId: 'app-1',
    assistantId: 'assist-1',
    upstreamTimeoutMs: 300000,
    maxRetries: 1,
    modelMap: { 'ge-streamassist': '' },
    bearerToken: 'fake-bearer-token',
    ...overrides,
  };
}

/** GE SSE 单事件 data 行文本（stream-normal 夹具同款结构）。 */
function sseData(json: string): string {
  return `data: ${json}\n\n`;
}

/** 构造一条 GE text 事件的 SSE 帧。 */
function textFrame(text: string): string {
  return sseData(JSON.stringify({ answer: { replies: [{ groundedContent: { content: { text } } }] } }));
}

/** 构造一条 GE thought 事件的 SSE 帧。 */
function thoughtFrame(text: string): string {
  return sseData(
    JSON.stringify({
      answer: { replies: [{ groundedContent: { content: { thought: true, text } } }] },
    }),
  );
}

/** body 为 ReadableStream 的 fake 2xx SSE Response，chunks 逐段下发。 */
function streamResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

/** metrics 收集桩：observeAttempt 入参全量记录。 */
function fakeMetrics(): { metrics: AttemptMetrics; observed: Array<AttemptLedgerDraft & { callerId: string; model: string }> } {
  const observed: Array<AttemptLedgerDraft & { callerId: string; model: string }> = [];
  return { metrics: { observeAttempt: (d) => observed.push(d) }, observed };
}

/** ledger 收集桩。 */
function fakeOnLedger(): { onLedger: (e: AttemptLedgerEvent) => void; ledgers: AttemptLedgerEvent[] } {
  const ledgers: AttemptLedgerEvent[] = [];
  return { onLedger: (e) => ledgers.push(e), ledgers };
}

/** 组装 ExecuteDeps：fetchImpl/selector/config 可注入。 */
function makeDeps(options: {
  fetchImpl: ExecuteDeps['fetchImpl'];
  selector?: FakeSelector;
  config?: AdapterConfig;
  onLedger?: (e: AttemptLedgerEvent) => void;
}): ExecuteDeps {
  const { metrics } = fakeMetrics();
  return {
    fetchImpl: options.fetchImpl,
    provider: new StaticTokenCredentialProvider('fake-bearer-token'),
    selector: options.selector ?? createFakeSelector(),
    config: options.config ?? testConfig(),
    onLedger: options.onLedger ?? (() => {}),
    metrics,
  };
}

/** 组装 ExecuteInput：body/model 可覆写。 */
function makeInput(overrides?: Partial<ExecuteInput>): ExecuteInput {
  return {
    callerId: 'caller-1',
    model: 'ge-streamassist',
    body: {
      model: 'ge-streamassist',
      stream: true,
      messages: [{ role: 'user', content: '你好' }],
    },
    correlationId: 'corr-1',
    signal: new AbortController().signal,
    ...overrides,
  };
}

/** 消费生成器：chunk 帧文本进 frames，error 进 errors，end 计数。 */
async function collectEvents(gen: AsyncGenerator<ExecutorEvent>): Promise<{
  frames: string[];
  errors: AdapterError[];
  endCount: number;
}> {
  const frames: string[] = [];
  const errors: AdapterError[] = [];
  let endCount = 0;
  for await (const event of gen) {
    if (event.type === 'chunk') frames.push(event.data);
    else if (event.type === 'error') errors.push(event.error);
    else endCount += 1;
  }
  return { frames, errors, endCount };
}

/** 预置租约（identityId 可指定），供断言 lease 字段透传。 */
function presetLease(identityId = 'fake-identity'): IdentityLease {
  return {
    attemptId: 'att_00000000-0000-4000-8000-000000000001',
    identityId,
    scope: 'scope-1',
    internalSessionId: 'ge-session-1',
  };
}

/** 解析 SSE 帧事件：剥掉 data: 前缀与尾随换行后 JSON.parse。 */
function parseFrame<T = Record<string, unknown>>(frame: string): T {
  expect(frame.startsWith('data: ')).toBe(true);
  return JSON.parse(frame.slice('data: '.length).trim()) as T;
}

describe('executeAssist 成功场景（流式）', () => {
  it('逐事件转帧：首帧 role → thought → text×2 → finish(stop) → [DONE] → end', async () => {
    const fetchCalls: RequestInit[] = [];
    const fetchImpl: ExecuteDeps['fetchImpl'] = async (_url, init) => {
      fetchCalls.push(init ?? {});
      return streamResponse([
        sseData(JSON.stringify({ sessionInfo: { session: 'projects/x/sessions/s1' } })),
        thoughtFrame('正在查询订单状态'),
        textFrame('您的订单已在配送中'),
        textFrame('，预计今天送达。'),
        sseData('[DONE]'),
      ]);
    };
    const lease = presetLease();
    const selector = createFakeSelector({ leases: [lease] });
    const { onLedger, ledgers } = fakeOnLedger();
    const { metrics, observed } = fakeMetrics();
    const deps: ExecuteDeps = {
      fetchImpl,
      provider: new StaticTokenCredentialProvider('fake-bearer-token'),
      selector,
      config: testConfig(),
      onLedger,
      metrics,
    };

    const { frames, errors, endCount } = await collectEvents(
      executeAssist(deps, makeInput()),
    );

    // 上游 payload 不含会话键：query.text 为用户消息文本。
    const reqBody = JSON.parse(String(fetchCalls[0]?.body)) as { query: { text: string } };
    expect(reqBody.query.text).toBe('你好');

    // 帧序列：首帧 role → thought → text×2 → finish → [DONE]。
    expect(frames).toHaveLength(6);
    const first = parseFrame<{ choices: [{ delta: Record<string, unknown> }] }>(frames[0]!);
    expect(first.choices[0]!.delta).toEqual({ role: 'assistant' });
    const thoughtChunk = parseFrame<{
      choices: [{ delta: { reasoning_content?: string; content?: string } }];
    }>(frames[1]!);
    expect(thoughtChunk.choices[0]!.delta).toEqual({ reasoning_content: '正在查询订单状态' });
    const textChunk1 = parseFrame<{ choices: [{ delta: { content?: string } }] }>(frames[2]!);
    expect(textChunk1.choices[0]!.delta).toEqual({ content: '您的订单已在配送中' });
    const textChunk2 = parseFrame<{ choices: [{ delta: { content?: string } }] }>(frames[3]!);
    expect(textChunk2.choices[0]!.delta).toEqual({ content: '，预计今天送达。' });
    const finish = parseFrame<{
      choices: [{ delta: Record<string, unknown>; finish_reason: string | null }];
    }>(frames[4]!);
    expect(finish.choices[0]!.finish_reason).toBe('stop');
    expect(frames[5]).toBe(doneFrame());

    // 全部帧共享同一 chatId（chatcmpl-<12hex>）与 model。
    const ids = frames.slice(0, 5).map((f) => (parseFrame<{ id: string }>(f)).id);
    expect(new Set(ids).size).toBe(1);
    expect(ids[0]).toMatch(/^chatcmpl-[0-9a-f]{12}$/);

    // 无错误，end 恰一次。
    expect(errors).toHaveLength(0);
    expect(endCount).toBe(1);

    // 台账：success，租约字段透传，errorClass 为 null。
    expect(ledgers).toHaveLength(1);
    expect(ledgers[0]).toMatchObject({
      attemptId: lease.attemptId,
      attemptNo: 1,
      status: 'success',
      errorClass: null,
      switchedIdentity: false,
      lease: { identityId: 'fake-identity', scope: 'scope-1', internalSessionId: 'ge-session-1' },
    });
    expect(ledgers[0]!.firstChunkMs).not.toBeNull();
    expect(ledgers[0]!.totalMs).toBeGreaterThanOrEqual(0);
    // 关联字段随端口入参下发：correlationId 与对外 request_id 同值，callerId/model 同 metrics。
    expect(ledgers[0]).toMatchObject({
      correlationId: 'corr-1',
      callerId: 'caller-1',
      model: 'ge-streamassist',
    });

    // metrics 与 ledger 同步：一次尝试各一条，callerId/model 附带。
    expect(observed).toHaveLength(1);
    expect(observed[0]).toMatchObject({ callerId: 'caller-1', model: 'ge-streamassist' });
  });
});

describe('executeAssist 取消', () => {
  it('执行中 abort：上游 signal 同步 abort，产 end（无 chunk/error），release(cancelled) 恰一次', async () => {
    const controller = new AbortController();
    const fetchCalls: RequestInit[] = [];
    const fetchImpl: ExecuteDeps['fetchImpl'] = async (_url, init) => {
      fetchCalls.push(init ?? {});
      // 模拟真实 fetch：外部 abort 会掐断连接，body 流以 AbortError 报错。
      const upstream = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new TextEncoder().encode(textFrame('第一段')));
          (init?.signal ?? new AbortController().signal).addEventListener('abort', () => {
            c.error(new DOMException('The operation was aborted.', 'AbortError'));
          });
        },
      });
      return new Response(upstream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    };
    const lease = presetLease();
    const selector = createFakeSelector({ leases: [lease] });
    const { onLedger, ledgers } = fakeOnLedger();
    const deps = makeDeps({ fetchImpl, selector, onLedger });

    // 消费到首个内容 chunk 后取消，随后继续迭代到生成器终止。
    const events: ExecutorEvent[] = [];
    for await (const ev of executeAssist(deps, makeInput({ signal: controller.signal }))) {
      events.push(ev);
      if (ev.type === 'chunk' && events.filter((e) => e.type === 'chunk').length === 2) {
        controller.abort();
      }
    }

    // fake fetch 收到的合并 signal 已 aborted。
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]!.signal).toBeInstanceOf(AbortSignal);
    expect((fetchCalls[0]!.signal as AbortSignal).aborted).toBe(true);

    // chunk 恰两个（首帧 + 已收到的内容），无 error，end 恰一次。
    const chunks = events.filter((e) => e.type === 'chunk');
    expect(chunks).toHaveLength(2);
    expect(events.filter((e) => e.type === 'error')).toHaveLength(0);
    expect(events.filter((e) => e.type === 'end')).toHaveLength(1);

    // 台账记 cancelled，attemptNo=1。
    expect(ledgers).toHaveLength(1);
    expect(ledgers[0]).toMatchObject({
      attemptId: lease.attemptId,
      attemptNo: 1,
      status: 'cancelled',
      errorClass: null,
    });

    // release 恰一次，结果为 cancelled。
    expect(selector.releaseCalls).toHaveLength(1);
    expect(selector.releaseCalls[0]!.result).toBe('cancelled');
    expect(selector.releaseCalls[0]!.lease.attemptId).toBe(lease.attemptId);
    expect(selector.selectCalls).toHaveLength(1);
  });
});

describe('executeAssist 成功场景（非流式）', () => {
  it('收集全部 text 为整段 chunk（thought 进 reasoning_content）+ finish chunk + end', async () => {
    const fetchImpl: ExecuteDeps['fetchImpl'] = async () =>
      streamResponse([
        sseData(JSON.stringify({ sessionInfo: { session: 'projects/x/sessions/s1' } })),
        thoughtFrame('思考过程片段'),
        textFrame('第一段回答。'),
        textFrame('第二段回答。'),
        sseData('[DONE]'),
      ]);
    const lease = presetLease();
    const selector = createFakeSelector({ leases: [lease] });
    const { onLedger, ledgers } = fakeOnLedger();
    const deps = makeDeps({ fetchImpl, selector, onLedger });

    // stream 缺省 false：走非流式收集路径。
    const { frames, errors, endCount } = await collectEvents(
      executeAssist(deps, makeInput({
        body: { model: 'ge-streamassist', messages: [{ role: 'user', content: '你好' }] },
      })),
    );

    // 恰两个 chunk：整段 content（含 reasoning_content）与 finish。
    expect(frames).toHaveLength(2);
    const main = parseFrame<{
      choices: [{ delta: { content?: string; reasoning_content?: string }; finish_reason: string | null }];
    }>(frames[0]!);
    expect(main.choices[0]!.delta).toEqual({
      content: '第一段回答。第二段回答。',
      reasoning_content: '思考过程片段',
    });
    expect(main.choices[0]!.finish_reason).toBeNull();
    const finish = parseFrame<{
      choices: [{ delta: Record<string, unknown>; finish_reason: string | null }];
    }>(frames[1]!);
    expect(finish.choices[0]!.finish_reason).toBe('stop');
    expect(finish.choices[0]!.delta).toEqual({});

    expect(errors).toHaveLength(0);
    expect(endCount).toBe(1);
    expect(ledgers).toHaveLength(1);
    expect(ledgers[0]!.status).toBe('success');
  });
});

describe('executeAssist 断流（输出前）', () => {
  it('maxRetries=1：首帧前连接被掐断触发重试，新 attemptId/attemptNo=2/switchedIdentity=false，最终成功', async () => {
    const fetchCalls: RequestInit[] = [];
    const fetchImpl: ExecuteDeps['fetchImpl'] = async (_url, init) => {
      fetchCalls.push(init ?? {});
      if (fetchCalls.length === 1) {
        // 第一次：任何 SSE 帧产出前连接被掐断（连接类故障）。
        const broken = new ReadableStream<Uint8Array>({
          start(c) {
            c.error(new Error('connection reset by peer'));
          },
        });
        return new Response(broken, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }
      // 第二次：完整成功流。
      return streamResponse([textFrame('重试后的回答'), sseData('[DONE]')]);
    };

    // 两次尝试同身份（fake 默认 identityId 一致）：switchedIdentity 应为 false。
    const lease1 = presetLease('fake-identity');
    const lease2: IdentityLease = {
      ...presetLease('fake-identity'),
      attemptId: 'att_00000000-0000-4000-8000-000000000002',
    };
    const selector = createFakeSelector({ leases: [lease1, lease2] });
    const { onLedger, ledgers } = fakeOnLedger();
    const { metrics, observed } = fakeMetrics();
    const deps: ExecuteDeps = {
      fetchImpl,
      provider: new StaticTokenCredentialProvider('fake-bearer-token'),
      selector,
      config: testConfig({ maxRetries: 1 }),
      onLedger,
      metrics,
    };

    const { frames, errors, endCount } = await collectEvents(
      executeAssist(deps, makeInput()),
    );

    // fake fetch 被调用两次（一次重试）。
    expect(fetchCalls).toHaveLength(2);
    expect(selector.selectCalls).toHaveLength(2);
    expect(selector.releaseCalls).toHaveLength(2);
    expect(selector.releaseCalls[0]).toMatchObject({ result: 'failed' });
    expect(selector.releaseCalls[0]!.lease.attemptId).toBe(lease1.attemptId);
    expect(selector.releaseCalls[1]).toMatchObject({ result: 'success' });

    // 台账两条：failed（attemptNo=1）与 success（attemptNo=2，新 attemptId）。
    expect(ledgers).toHaveLength(2);
    expect(ledgers[0]).toMatchObject({
      attemptId: lease1.attemptId,
      attemptNo: 1,
      status: 'failed',
      switchedIdentity: false,
      firstChunkMs: null,
    });
    expect(ledgers[1]).toMatchObject({
      attemptId: lease2.attemptId,
      attemptNo: 2,
      status: 'success',
      switchedIdentity: false,
    });
    expect(ledgers[1]!.attemptId).not.toBe(ledgers[0]!.attemptId);
    expect(observed).toHaveLength(2);

    // 最终成功产出内容 chunk，无 error，end 恰一次。
    const contentChunks = frames
      .filter((f) => f !== doneFrame())
      .map((f) => parseFrame<{ choices: [{ delta: { content?: string } }] }>(f))
      .filter((c) => c.choices[0]!.delta.content !== undefined);
    expect(contentChunks).toHaveLength(1);
    expect(contentChunks[0]!.choices[0]!.delta.content).toBe('重试后的回答');
    expect(errors).toHaveLength(0);
    expect(endCount).toBe(1);
  });
});

describe('executeAssist 断流（输出后）', () => {
  it('已产出 2 个 text chunk 后上游断开：缓冲内容仍以 chunk 下发 → error(retryable=true) → end，无第二次尝试', async () => {
    const fetchCalls: RequestInit[] = [];
    const fetchImpl: ExecuteDeps['fetchImpl'] = async (_url, init) => {
      fetchCalls.push(init ?? {});
      // 前三次读取各得一段文本帧，第四次读取连接断开（无 [DONE]）。
      // 用 pull 逐读供给：start 里同步 error 会丢弃已入队块。
      const encoder = new TextEncoder();
      let reads = 0;
      const segments = ['第一段', '第二段', '第三段'];
      const broken = new ReadableStream<Uint8Array>({
        pull(c) {
          reads += 1;
          if (reads <= segments.length) {
            c.enqueue(encoder.encode(textFrame(segments[reads - 1]!)));
          } else {
            c.error(new Error('connection reset by peer'));
          }
        },
      });
      return new Response(broken, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    };
    const lease = presetLease();
    const selector = createFakeSelector({ leases: [lease] });
    const { onLedger, ledgers } = fakeOnLedger();
    const deps = makeDeps({ fetchImpl, selector, onLedger, config: testConfig({ maxRetries: 1 }) });

    // 保留事件顺序：断言缓冲内容 chunk 全部下发之后才出现 error。
    const events: ExecutorEvent[] = [];
    for await (const ev of executeAssist(deps, makeInput())) {
      events.push(ev);
    }

    // 无第二次尝试：fake fetch 只被调用一次，select/release 各一次。
    expect(fetchCalls).toHaveLength(1);
    expect(selector.selectCalls).toHaveLength(1);
    expect(selector.releaseCalls).toHaveLength(1);
    expect(selector.releaseCalls[0]).toMatchObject({ result: 'failed' });
    expect(selector.releaseCalls[0]!.lease.attemptId).toBe(lease.attemptId);

    // 顺序：header → 3 段内容 chunk（含断开前已收到但未下发的缓冲内容）→ error → end。
    const types = events.map((e) => e.type);
    expect(types[0]).toBe('chunk');
    expect(types[types.length - 1]).toBe('end');
    expect(types[types.length - 2]).toBe('error');
    const chunkFrames = events
      .filter((e): e is Extract<ExecutorEvent, { type: 'chunk' }> => e.type === 'chunk')
      .map((e) => e.data)
      .filter((f) => f !== doneFrame());
    const contents = chunkFrames
      .map((f) => parseFrame<{ choices: [{ delta: { content?: string } }] }>(f))
      .map((c) => c.choices[0]!.delta.content)
      .filter((c): c is string => c !== undefined);
    expect(contents).toEqual(['第一段', '第二段', '第三段']);

    // 恰一个 error 事件：半途断流归一为连接类故障，retryable=true 供调用方整请求重试。
    const errorEvents = events.filter(
      (e): e is Extract<ExecutorEvent, { type: 'error' }> => e.type === 'error',
    );
    expect(errorEvents).toHaveLength(1);
    expect(errorEvents[0]!.error.retryable).toBe(true);
    expect(errorEvents[0]!.error.kind).toBe('upstream_unavailable');

    // 台账：单条 failed；内容事件已到达，firstChunkMs 非空。
    expect(ledgers).toHaveLength(1);
    expect(ledgers[0]).toMatchObject({
      attemptId: lease.attemptId,
      attemptNo: 1,
      status: 'failed',
    });
    expect(ledgers[0]!.firstChunkMs).not.toBeNull();
  });
});

describe('executeAssist 重试边界（裁决 2）', () => {
  it('上游 429：错误层 retryable=true 但编排不自动重试，单次尝试后 error + end', async () => {
    const fetchImpl: ExecuteDeps['fetchImpl'] = async () =>
      new Response('rate limited', { status: 429, headers: { 'Content-Type': 'text/plain' } });
    const selector = createFakeSelector();
    const { onLedger, ledgers } = fakeOnLedger();
    const deps = makeDeps({ fetchImpl, selector, onLedger });

    const { frames, errors, endCount } = await collectEvents(executeAssist(deps, makeInput()));

    expect(selector.selectCalls).toHaveLength(1);
    expect(selector.releaseCalls).toHaveLength(1);
    expect(selector.releaseCalls[0]!.result).toBe('failed');
    expect(errors).toHaveLength(1);
    // 错误层标记可重试（供调用方/准入层整请求重试），但执行编排不自动重试。
    expect(errors[0]!.retryable).toBe(true);
    expect(errors[0]!.errorClass).toBe('upstream_status_429');
    expect(endCount).toBe(1);
    expect(ledgers).toHaveLength(1);
    expect(ledgers[0]).toMatchObject({ attemptNo: 1, status: 'failed' });
    // 无任何 chunk 下发（输出未开始）。
    expect(frames).toHaveLength(0);
  });

  it('凭证缺失：provider 取不到令牌时不重试，单次尝试后 error + end', async () => {
    // 凭证在构造请求头阶段就缺失，fetch 不应被调用。
    let fetchCalls = 0;
    const fetchImpl: ExecuteDeps['fetchImpl'] = async () => {
      fetchCalls += 1;
      return new Response('', { status: 200 });
    };
    const selector = createFakeSelector();
    const { onLedger, ledgers } = fakeOnLedger();
    const deps = makeDeps({ fetchImpl, selector, onLedger, config: testConfig({ maxRetries: 2 }) });
    // 覆盖 makeDeps 默认的静态令牌：重试也补不出凭证。
    deps.provider = new StaticTokenCredentialProvider(null);

    const { frames, errors, endCount } = await collectEvents(executeAssist(deps, makeInput()));

    expect(fetchCalls).toBe(0);
    // 重试不会补出凭证：不得再选身份，也不得把身份多标一次 failed。
    expect(selector.selectCalls).toHaveLength(1);
    expect(selector.releaseCalls).toHaveLength(1);
    expect(selector.releaseCalls[0]!.result).toBe('failed');
    expect(errors).toHaveLength(1);
    expect(errors[0]!.errorClass).toBe('credential_missing');
    expect(errors[0]!.retryable).toBe(false);
    expect(endCount).toBe(1);
    expect(ledgers).toHaveLength(1);
    expect(ledgers[0]).toMatchObject({
      attemptNo: 1,
      status: 'failed',
      errorClass: 'credential_missing',
    });
    expect(frames).toHaveLength(0);
  });

  it('连续输出前失败且 maxRetries=1：恰好两次尝试后放弃，第二个 error 事件收场', async () => {
    const fetchImpl: ExecuteDeps['fetchImpl'] = async () => {
      const broken = new ReadableStream<Uint8Array>({
        start(c) {
          c.error(new Error('connection reset by peer'));
        },
      });
      return new Response(broken, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    };
    const selector = createFakeSelector();
    const { onLedger, ledgers } = fakeOnLedger();
    const deps = makeDeps({ fetchImpl, selector, onLedger, config: testConfig({ maxRetries: 1 }) });

    const { errors, endCount } = await collectEvents(executeAssist(deps, makeInput()));

    expect(selector.selectCalls).toHaveLength(2);
    expect(selector.releaseCalls).toHaveLength(2);
    expect(ledgers).toHaveLength(2);
    expect(ledgers[0]).toMatchObject({ attemptNo: 1, status: 'failed' });
    expect(ledgers[1]).toMatchObject({ attemptNo: 2, status: 'failed' });
    expect(errors).toHaveLength(1);
    expect(errors[0]!.kind).toBe('upstream_body');
    expect(endCount).toBe(1);
  });
});

describe('executeAssist 台账回调抛错隔离（终审必修 2）', () => {
  it('成功流 + onLedger 抛错：chunk/finish/done/end 仍完整产出，不向调用方抛异常', async () => {
    const fetchImpl: ExecuteDeps['fetchImpl'] = async () =>
      streamResponse([
        sseData(JSON.stringify({ sessionInfo: { session: 'projects/x/sessions/s1' } })),
        textFrame('回调抛错后的回答'),
        sseData('[DONE]'),
      ]);
    const lease = presetLease();
    const selector = createFakeSelector({ leases: [lease] });
    let ledgerCalls = 0;
    const deps: ExecuteDeps = {
      fetchImpl,
      provider: new StaticTokenCredentialProvider('fake-bearer-token'),
      selector,
      config: testConfig(),
      onLedger: () => {
        ledgerCalls += 1;
        throw new Error('ledger sink broken');
      },
      metrics: fakeMetrics().metrics,
    };

    // 消费全程不抛异常：修复前 emitLedger 的抛错会以生成器异常逃逸，此处直接失败。
    const events: ExecutorEvent[] = [];
    for await (const ev of executeAssist(deps, makeInput())) {
      events.push(ev);
    }

    // 回调确实被调用过（成功收场恰一次），抛错被吞掉；租约照常释放。
    expect(ledgerCalls).toBe(1);
    expect(selector.releaseCalls).toHaveLength(1);
    expect(selector.releaseCalls[0]!.result).toBe('success');

    // 事件序列完整：role 首帧 → 内容 → finish(stop) → [DONE] → end，无 error。
    const types = events.map((e) => e.type);
    expect(types).toEqual(['chunk', 'chunk', 'chunk', 'chunk', 'end']);
    const frames = events
      .filter((e): e is Extract<ExecutorEvent, { type: 'chunk' }> => e.type === 'chunk')
      .map((e) => e.data);
    const first = parseFrame<{ choices: [{ delta: Record<string, unknown> }] }>(frames[0]!);
    expect(first.choices[0]!.delta).toEqual({ role: 'assistant' });
    const finish = parseFrame<{ choices: [{ finish_reason: string | null }] }>(frames[2]!);
    expect(finish.choices[0]!.finish_reason).toBe('stop');
    expect(frames[3]).toBe(doneFrame());
    expect(events.filter((e) => e.type === 'error')).toHaveLength(0);
  });

  it('成功流 + metrics.observeAttempt 抛错：事件序列同样完整，onLedger 照常记录', async () => {
    const fetchImpl: ExecuteDeps['fetchImpl'] = async () =>
      streamResponse([textFrame('指标抛错后的回答'), sseData('[DONE]')]);
    const lease = presetLease();
    const selector = createFakeSelector({ leases: [lease] });
    const { onLedger, ledgers } = fakeOnLedger();
    let observeCalls = 0;
    const deps: ExecuteDeps = {
      fetchImpl,
      provider: new StaticTokenCredentialProvider('fake-bearer-token'),
      selector,
      config: testConfig(),
      onLedger,
      metrics: {
        observeAttempt: () => {
          observeCalls += 1;
          throw new Error('metrics registry broken');
        },
      },
    };

    const events: ExecutorEvent[] = [];
    for await (const ev of executeAssist(deps, makeInput())) {
      events.push(ev);
    }

    // 指标回调被调用过且抛错被吞掉；onLedger 不受牵连，照常记一条 success。
    expect(observeCalls).toBe(1);
    expect(ledgers).toHaveLength(1);
    expect(ledgers[0]).toMatchObject({ attemptId: lease.attemptId, status: 'success' });

    // 事件序列完整：4 帧 + end，无 error。
    const types = events.map((e) => e.type);
    expect(types).toEqual(['chunk', 'chunk', 'chunk', 'chunk', 'end']);
    const frames = events
      .filter((e): e is Extract<ExecutorEvent, { type: 'chunk' }> => e.type === 'chunk')
      .map((e) => e.data);
    const finish = parseFrame<{ choices: [{ finish_reason: string | null }] }>(frames[2]!);
    expect(finish.choices[0]!.finish_reason).toBe('stop');
    expect(frames[3]).toBe(doneFrame());
    expect(events.filter((e) => e.type === 'error')).toHaveLength(0);
  });
});
