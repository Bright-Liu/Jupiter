import { describe, expect, it } from 'vitest';

import {
  chatCompletionToResponses,
  mapFinishToStatus,
  mapUsageToResponses,
  type ChatCompletionContext,
} from '../../src/protocol/responses-translate.js';
import { chatFrame, finishFrame, newSink, SSE_DONE, stubReply } from './responses-helpers.js';

/**
 * Responses 回程翻译单测（add-openai-responses-api tasks.md 2.1/2.2/3.1/4.4）：
 * 非流式对象逐字段、finish 映射表、usage 双入口黄金例与缺失诚实置空、
 * SSE 分帧器的半包/合写/CR-LF/注释行行为（快照见 responses-sse-snapshot.test.ts）。
 */

const CTX: ChatCompletionContext = {
  responseId: 'resp_r1',
  messageId: 'msg_m1',
  fallbackCreatedAt: 1_700_000_000,
  model: 'agy-gemini-4-carbon',
};

/** 非流式上游 completion 构造助手。 */
function completion(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'chatcmpl-1',
    created: 1_700_000_123,
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content: '你好' },
        finish_reason: 'stop',
        ...overrides,
      },
    ],
    ...{},
  };
}

describe('chatCompletionToResponses（tasks 2.1/2.2，design D3）', () => {
  it('maps a normal stop completion field by field with upstream created', () => {
    const interpreted = chatCompletionToResponses(completion(), CTX);
    expect(interpreted.kind).toBe('ok');
    if (interpreted.kind !== 'ok') return;
    expect(interpreted.response).toEqual({
      id: 'resp_r1',
      object: 'response',
      created_at: 1_700_000_123,
      status: 'completed',
      model: 'agy-gemini-4-carbon',
      output: [
        {
          id: 'msg_m1',
          type: 'message',
          status: 'completed',
          role: 'assistant',
          content: [{ type: 'output_text', text: '你好', annotations: [] }],
        },
      ],
      store: false,
      usage: null,
    });
    // 键顺序钉死（快照稳定性）：id/object/created_at/status/model/output/store/usage。
    expect(Object.keys(interpreted.response)).toEqual([
      'id',
      'object',
      'created_at',
      'status',
      'model',
      'output',
      'store',
      'usage',
    ]);
  });

  it('falls back to the injected clock when upstream created is missing', () => {
    const interpreted = chatCompletionToResponses({ choices: [{ message: { content: 'x' } }] }, CTX);
    expect(interpreted.kind === 'ok' && interpreted.response.created_at).toBe(1_700_000_000);
  });

  it('joins content parts (type text) with newline like the chat contentText', () => {
    const upstream = completion({
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: '第一段' }, { type: 'text', text: '第二段' }],
      },
    });
    const interpreted = chatCompletionToResponses(upstream, CTX);
    expect(interpreted.kind === 'ok' && interpreted.response.output[0]?.content[0]?.text).toBe('第一段\n第二段');
  });

  it('maps finish_reason length/content_filter to incomplete with details', () => {
    const length = chatCompletionToResponses(completion({ finish_reason: 'length' }), CTX);
    expect(length.kind === 'ok' && length.response.status).toBe('incomplete');
    expect(length.kind === 'ok' && length.response.incomplete_details).toEqual({ reason: 'max_output_tokens' });
    // incomplete 的 item status 与 response status 对齐（D3 表）。
    expect(length.kind === 'ok' && length.response.output[0]?.status).toBe('incomplete');

    const filter = chatCompletionToResponses(completion({ finish_reason: 'content_filter' }), CTX);
    expect(filter.kind === 'ok' && filter.response.incomplete_details).toEqual({ reason: 'content_filter' });
  });

  it('treats missing finish_reason as the default normal end (completed)', () => {
    const interpreted = chatCompletionToResponses(completion({ finish_reason: undefined }), CTX);
    expect(interpreted.kind === 'ok' && interpreted.response.status).toBe('completed');
  });

  it('flags upstream tool_calls as an anomaly (message or finish_reason)', () => {
    const withToolCalls = chatCompletionToResponses(
      completion({
        message: { role: 'assistant', content: null, tool_calls: [{ id: 't', type: 'function' }] },
      }),
      CTX,
    );
    expect(withToolCalls.kind).toBe('anomaly');

    const withToolFinish = chatCompletionToResponses(
      completion({ finish_reason: 'tool_calls', message: { role: 'assistant', content: '' } }),
      CTX,
    );
    expect(withToolFinish.kind).toBe('anomaly');
  });

  it('flags malformed payloads (no choices / non-object) as anomalies', () => {
    expect(chatCompletionToResponses({}, CTX).kind).toBe('anomaly');
    expect(chatCompletionToResponses('str', CTX).kind).toBe('anomaly');
    expect(chatCompletionToResponses(null, CTX).kind).toBe('anomaly');
  });
});

describe('mapFinishToStatus（design D3 表）', () => {
  it('maps the documented finish values', () => {
    expect(mapFinishToStatus('stop')).toEqual({ status: 'completed' });
    expect(mapFinishToStatus(undefined)).toEqual({ status: 'completed' });
    expect(mapFinishToStatus('length')).toEqual({ status: 'incomplete', incompleteReason: 'max_output_tokens' });
    expect(mapFinishToStatus('content_filter')).toEqual({ status: 'incomplete', incompleteReason: 'content_filter' });
  });
});

describe('mapUsageToResponses（tasks 4.4，design D7）', () => {
  it('maps the five-field ledger golden example 120/50/10/20/180', () => {
    expect(
      mapUsageToResponses({
        prompt_tokens: 120,
        candidates_tokens: 50,
        thoughts_tokens: 10,
        cached_tokens: 20,
        total_tokens: 180,
        quotatype: 'normal',
      }),
    ).toEqual({
      input_tokens: 120,
      input_tokens_details: { cached_tokens: 20 },
      output_tokens: 60,
      output_tokens_details: { reasoning_tokens: 10 },
      total_tokens: 180,
    });
  });

  it('maps the chat wire form directly including details', () => {
    expect(
      mapUsageToResponses({
        prompt_tokens: 120,
        completion_tokens: 60,
        total_tokens: 180,
        prompt_tokens_details: { cached_tokens: 20 },
        completion_tokens_details: { reasoning_tokens: 10 },
      }),
    ).toEqual({
      input_tokens: 120,
      input_tokens_details: { cached_tokens: 20 },
      output_tokens: 60,
      output_tokens_details: { reasoning_tokens: 10 },
      total_tokens: 180,
    });
  });

  it('omits detail sub-objects when the value is 0', () => {
    expect(
      mapUsageToResponses({ prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }),
    ).toEqual({ input_tokens: 10, output_tokens: 5, total_tokens: 15 });
  });

  it('trusts total_tokens when input+output disagree (no detail fabrication)', () => {
    const usage = mapUsageToResponses({ prompt_tokens: 100, completion_tokens: 50, total_tokens: 120 });
    expect(usage).toEqual({ input_tokens: 100, output_tokens: 50, total_tokens: 120 });
  });

  it('sums candidates+thoughts when only ledger five fields are present', () => {
    expect(
      mapUsageToResponses({ prompt_tokens: 8, candidates_tokens: 3, thoughts_tokens: 2, total_tokens: 13 }),
    ).toEqual({
      input_tokens: 8,
      output_tokens: 5,
      output_tokens_details: { reasoning_tokens: 2 },
      total_tokens: 13,
    });
  });

  it('returns null for missing/all-zero/invalid usage (honest null, no zero fabrication)', () => {
    expect(mapUsageToResponses(undefined)).toBeNull();
    expect(mapUsageToResponses(null)).toBeNull();
    expect(mapUsageToResponses({})).toBeNull();
    expect(mapUsageToResponses({ prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 })).toBeNull();
    expect(mapUsageToResponses({ prompt_tokens: 0, candidates_tokens: 0, thoughts_tokens: 0, total_tokens: 0 })).toBeNull();
    expect(mapUsageToResponses('usage')).toBeNull();
  });
});

// ---- SSE 分帧器行为（tasks 3.1；九段序列快照归 responses-sse-snapshot.test.ts） ----

/** 构造固定 ID/时钟的 sink（快照稳定），桩 reply 与帧构造见 responses-helpers.ts。 */

/** 标准输入帧组：role 帧 → 两段文本 → finish → usage → [DONE]。 */
function standardFrames(): string {
  return [
    chatFrame({ role: 'assistant', content: '' }),
    chatFrame({ content: '你好' }),
    chatFrame({ content: '，世界' }),
    finishFrame('stop'),
    `data: ${JSON.stringify({
      id: 'chatcmpl-1',
      choices: [{ index: 0, delta: {}, finish_reason: null }],
      usage: { prompt_tokens: 120, completion_tokens: 60, total_tokens: 180 },
    })}\n\n`,
    SSE_DONE,
  ].join('');
}

describe('SSE 分帧器（tasks 3.1，design D4 分帧要求）', () => {
  it('handles byte-by-byte writes and multi-frame single writes identically', () => {
    const bytes = standardFrames();
    const byByte = stubReply();
    const sinkByte = newSink(byByte);
    sinkByte.onHeaders({ status: 200, contentType: 'text/event-stream', upstreamSessionId: null });
    const encoded = new TextEncoder().encode(bytes);
    for (const byte of encoded) sinkByte.write(new Uint8Array([byte]));

    const atOnce = stubReply();
    const sinkOnce = newSink(atOnce);
    sinkOnce.onHeaders({ status: 200, contentType: 'text/event-stream', upstreamSessionId: null });
    sinkOnce.write(encoded);

    expect(byByte.writes).toEqual(atOnce.writes);
    expect(byByte.writes.join('')).toContain('response.completed');
    expect(byByte.hijacked()).toBe(true);
    expect(byByte.head?.status).toBe(200);
    // 关联头经 getHeaders() 带出（design D9）。
    const headHeaders = (byByte.head?.headers ?? {}) as Record<string, string>;
    expect(headHeaders['x-request-id']).toBe('req_corr-1');
  });

  it('tolerates CR-LF framing, comment/heartbeat lines and keeps half packets buffered', () => {
    const reply = stubReply();
    const sink = newSink(reply);
    sink.onHeaders({ status: 200, contentType: 'text/event-stream', upstreamSessionId: null });
    // 半包：帧 JSON 从中间截断（跨 write 缓冲），且整段用 CR-LF 帧线 + 心跳注释行。
    sink.write(new TextEncoder().encode(': heartbeat\n\r\ndata: {"choices":[{"del'));
    expect(reply.writes.join('')).not.toContain('"delta":"半"');
    sink.write(new TextEncoder().encode('ta":{"content":"半"}}]}\r\n\r\n'));
    expect(reply.writes.join('')).toContain('"delta":"半"');
    sink.write(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"包"}}]}\n\ndata: [DONE]\n\n'));
    const output = reply.writes.join('');
    expect(output).toContain('"delta":"包"');
    expect(output).toContain('response.completed');
    expect(reply.ended()).toBe(true);
  });

  it('ignores garbage frames without forwarding upstream error text', () => {
    const reply = stubReply();
    const sink = newSink(reply);
    sink.onHeaders({ status: 200, contentType: 'text/event-stream', upstreamSessionId: null });
    sink.write(new TextEncoder().encode('data: not-json\n\ndata: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n'));
    const output = reply.writes.join('');
    expect(output).toContain('"delta":"ok"');
    expect(output).toContain('response.completed');
  });
});
