import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  chatFrame,
  finishFrame,
  newSink,
  SSE_DONE,
  stubReply,
  USAGE_FRAME,
} from './responses-helpers.js';

/**
 * Responses SSE 黄金快照（add-openai-responses-api tasks.md 3.2/3.4，design D4/D10）：
 * 固定 resp_r1/msg_m1/created_at=1700000000，断言九段事件的 event: 行与 data: JSON
 * 与夹具（test/fixtures/responses/*.snap）逐字一致；覆盖 completed/incomplete/failed
 * 三终态与含/不含 usage 两组。夹具是黄金守护：读取后整段 toBe 比对，任何漂移直接失败
 * （不用 toMatchFileSnapshot——它会静默改写夹具，削弱黄金语义）。
 */

const FIXTURE_DIR = join(__dirname, '../fixtures/responses');

/** 读取夹具原文（截尾换行归一，与 sink 输出逐字比较）。 */
function golden(name: string): string {
  return readFileSync(join(FIXTURE_DIR, name), 'utf8');
}

/** sink 全程驱动：onHeaders → 逐帧 write → end，返回原始 SSE 文本。 */
function runSink(frames: readonly string[]): string {
  const reply = stubReply();
  const sink = newSink(reply);
  sink.onHeaders({ status: 200, contentType: 'text/event-stream', upstreamSessionId: null });
  sink.write(new TextEncoder().encode(frames.join('')));
  sink.end();
  return reply.writes.join('');
}

describe('SSE 九段事件序列黄金快照（tasks 3.2/3.4）', () => {
  it('completed with usage: exact nine-segment sequence matches the golden fixture', () => {
    const output = runSink([
      chatFrame({ role: 'assistant', content: '' }),
      chatFrame({ content: '你好' }),
      chatFrame({ content: '，世界' }),
      finishFrame('stop'),
      USAGE_FRAME,
      SSE_DONE,
    ]);
    expect(output).toBe(golden('completed-with-usage.snap'));
    // 九段事件类型序列（spec「Responses 流式事件序列」）。
    const eventTypes = [...output.matchAll(/^event: (.+)$/gm)].map((match) => match[1]);
    expect(eventTypes).toEqual([
      'response.created',
      'response.in_progress',
      'response.output_item.added',
      'response.content_part.added',
      'response.output_text.delta',
      'response.output_text.delta',
      'response.output_text.done',
      'response.content_part.done',
      'response.output_item.done',
      'response.completed',
    ]);
    // delta 拼接 = done.text = completed.output[0].content[0].text（spec 一致性要求）。
    const deltas = [...output.matchAll(/^data: (.+)$/gm)]
      .map((match) => JSON.parse(match[1]) as { type?: string; delta?: string })
      .filter((data) => data.type === 'response.output_text.delta')
      .map((data) => data.delta ?? '');
    expect(deltas.join('')).toBe('你好，世界');
  });

  it('completed without usage frame: usage null in the terminal response', () => {
    const output = runSink([chatFrame({ content: '只有文本' }), finishFrame('stop'), SSE_DONE]);
    expect(output).toBe(golden('completed-no-usage.snap'));
  });

  it('finish_reason length: delta/done then response.incomplete (no completed)', () => {
    const output = runSink([chatFrame({ content: '被截断的' }), finishFrame('length'), SSE_DONE]);
    expect(output).toBe(golden('incomplete-length.snap'));
    expect(output).not.toContain('"response.completed"');
    expect(output).toContain('"reason":"max_output_tokens"');
  });

  it('upstream error frame: response.failed with code/message summary then end', () => {
    const output = runSink([
      chatFrame({ content: '先有一点文本' }),
      `data: ${JSON.stringify({ error: { message: 'internal upstream boom', code: 'agy_x' } })}\n\n`,
      SSE_DONE, // error 帧已收敛终态：后续帧幂等忽略
    ]);
    expect(output).toBe(golden('failed-error-frame.snap'));
    // 不透传上游敏感文本（D8）。
    expect(output).not.toContain('internal upstream boom');
  });

  it('unrequested tool_calls delta: response.failed without fabricated text', () => {
    const output = runSink([
      chatFrame({ content: '文本' }),
      chatFrame({ tool_calls: [{ index: 0, id: 't1', type: 'function' }] }),
      finishFrame('stop'),
      SSE_DONE,
    ]);
    expect(output).toBe(golden('failed-tool-calls.snap'));
    expect(output).not.toContain('response.completed');
  });

  it('zero-text round still converges deterministically (empty deltas → completed)', () => {
    const output = runSink([finishFrame('stop'), SSE_DONE]);
    expect(output).toBe(golden('completed-empty.snap'));
  });

  it('converges once: [DONE] and sink end are idempotent; late writes are ignored', () => {
    const reply = stubReply();
    const sink = newSink(reply);
    sink.onHeaders({ status: 200, contentType: 'text/event-stream', upstreamSessionId: null });
    sink.write(new TextEncoder().encode([chatFrame({ content: '一遍' }), SSE_DONE].join('')));
    const afterDone = reply.writes.join('');
    sink.end();
    sink.write(new TextEncoder().encode(chatFrame({ content: '迟到帧' })));
    sink.end();
    expect(reply.writes.join('')).toBe(afterDone);
    expect(reply.ended()).toBe(true);
  });

  it('abortStream truncates silently: no terminal event, connection closed', () => {
    const reply = stubReply();
    const sink = newSink(reply);
    sink.onHeaders({ status: 200, contentType: 'text/event-stream', upstreamSessionId: null });
    sink.write(new TextEncoder().encode(chatFrame({ content: '半个回合' })));
    sink.abortStream();
    sink.end();
    sink.abortStream();
    const output = reply.writes.join('');
    expect(output).not.toContain('response.completed');
    expect(output).not.toContain('response.failed');
    expect(output).toContain('"delta":"半个回合"');
    expect(reply.ended()).toBe(true);
  });

  it('failStream emits response.failed for dispatch-level upstream errors after headers', () => {
    const reply = stubReply();
    const sink = newSink(reply);
    sink.onHeaders({ status: 200, contentType: 'text/event-stream', upstreamSessionId: null });
    sink.write(new TextEncoder().encode(chatFrame({ content: '已开始的流' })));
    sink.failStream({ code: 'model_dispatch_upstream_error', message: 'upstream stream failed' });
    const output = reply.writes.join('');
    expect(output).toContain('"response.failed"');
    expect(output).toContain('upstream stream failed');
    expect(reply.ended()).toBe(true);
  });
});
