/**
 * SSE/JSON 响应解析与 OpenAI 分片转换单元测试（Task 5 Step 1 / Step 4）。
 *
 * 断言口径来自 task-5-brief.md 与裁决：
 * - 五个夹具经 callStreamAssist + consumeUpstream 真实管道逐一驱动：
 *   正常 SSE 流按序产出 session/thought/text 事件（空 replies 与 [DONE] 不产出）；
 *   非流式 JSON 按 answer.replies 逐条产出事件；空响应抛 UpstreamBodyError；
 *   截断 JSON 抛 UpstreamBodyError 且 message 不携带原始乱文；HTML 404 页抛
 *   UpstreamBodyError 且 message 不含页面原文、含 upstream 字样；
 * - html 夹具内埋 ya29.fake-example，锁死 detail「先 redact 后截断」的顺序
 *   （Task 4 审查 Minor 1 的回归防线）；
 * - classifyUpstreamBody 纯函数按 brief 规则逐条断言；
 * - 单事件 JSON 解析失败安静跳过（内联事件，不占夹具）；
 * - OpenAI 分片：makeChatChunk 帧形态、chunkToSse 尾随双换行、doneFrame、
 *   sseHeader 首帧含 role delta；assembleNonStreamResponse 的 thought 进
 *   reasoning_content 不进 content，无 usage 字段。
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import type { AdapterConfig } from '../../src/config.js';
import { AdapterError } from '../../src/errors.js';
import { redactText } from '../../src/redact.js';
import {
  assembleNonStreamResponse,
  chunkToSse,
  doneFrame,
  makeChatChunk,
  sseHeader,
} from '../../src/protocol/openai-response.js';
import { StaticTokenCredentialProvider } from '../../src/upstream/credentials.js';
import {
  callStreamAssist,
  UpstreamBodyError,
  type FetchLike,
  type SseEvent,
} from '../../src/upstream/client.js';
import {
  classifyUpstreamBody,
  consumeUpstream,
  parseAssistEvents,
  parseFullJsonResponse,
  type AssistEvent,
} from '../../src/upstream/sse-parse.js';

/** 读取夹具原文（UTF-8）。 */
function fixture(name: string): string {
  return readFileSync(new URL(`../fixtures/${name}`, import.meta.url), 'utf8');
}

/** 测试用配置：与上游客户端测试同款，标识符用非缺省值。 */
function testConfig(): AdapterConfig {
  return {
    port: 0,
    projectId: 'proj-1',
    location: 'global',
    appId: 'app-1',
    assistantId: 'assist-1',
    upstreamTimeoutMs: 300000,
    maxRetries: 1,
    modelMap: {},
    bearerToken: 'fake-bearer-token',
  };
}

/**
 * 经真实管道驱动 consumeUpstream：fetchImpl 回放夹具正文为 2xx 响应，
 * callStreamAssist 产出 UpstreamResponse 后交给 consumeUpstream 消费。
 */
async function collectEvents(body: string, contentType: string): Promise<AssistEvent[]> {
  const config = testConfig();
  const fetchImpl: FetchLike = async () =>
    new Response(body, { status: 200, headers: { 'Content-Type': contentType } });
  const resp = await callStreamAssist(
    {
      fetchImpl,
      provider: new StaticTokenCredentialProvider(config.bearerToken),
      config,
    },
    {},
    new AbortController().signal,
  );
  const events: AssistEvent[] = [];
  for await (const event of consumeUpstream(resp)) {
    events.push(event);
  }
  return events;
}

/** 驱动 consumeUpstream 并捕获其抛出的 UpstreamBodyError；未抛出则测试失败。 */
async function consumeError(body: string, contentType: string): Promise<UpstreamBodyError> {
  const config = testConfig();
  const fetchImpl: FetchLike = async () =>
    new Response(body, { status: 200, headers: { 'Content-Type': contentType } });
  const resp = await callStreamAssist(
    {
      fetchImpl,
      provider: new StaticTokenCredentialProvider(config.bearerToken),
      config,
    },
    {},
    new AbortController().signal,
  );
  try {
    for await (const _event of consumeUpstream(resp)) {
      // 消费到任何事件都说明没有按预期抛错，循环体刻意留空。
    }
  } catch (err) {
    expect(err).toBeInstanceOf(UpstreamBodyError);
    expect(err).toBeInstanceOf(AdapterError);
    return err as UpstreamBodyError;
  }
  throw new Error('预期 consumeUpstream 抛出 UpstreamBodyError，但未抛出');
}

/** 内联构造 SseEvent 异步流，供 parseAssistEvents 直测。 */
async function* inlineEvents(datas: string[]): AsyncGenerator<SseEvent> {
  for (const data of datas) {
    yield { data };
  }
}

/** 收集 parseAssistEvents 的全部事件。 */
async function collectInline(datas: string[]): Promise<AssistEvent[]> {
  const events: AssistEvent[] = [];
  for await (const event of parseAssistEvents(inlineEvents(datas))) {
    events.push(event);
  }
  return events;
}

describe('夹具 stream-normal.txt：正常 SSE 流', () => {
  it('按序产出 session、thought、text 事件；空 replies 与 [DONE] 不产出事件', async () => {
    const events = await collectEvents(fixture('stream-normal.txt'), 'text/event-stream');

    expect(events).toEqual([
      {
        kind: 'session',
        session:
          'projects/proj-1/locations/global/collections/default_collection/engines/app-1/sessions/session-1',
      },
      { kind: 'thought', text: '正在查询订单状态' },
      { kind: 'text', text: '您的订单已在配送中' },
      { kind: 'text', text: '，预计今天送达。' },
    ]);
  });
});

describe('夹具 json-full.json：非流式 JSON', () => {
  it('整个 body 一条 JSON，按 answer.replies 顺序产出 text 与 thought 事件及 session', async () => {
    const events = await collectEvents(fixture('json-full.json'), 'application/json');

    expect(events).toEqual([
      {
        kind: 'session',
        session:
          'projects/proj-1/locations/global/collections/default_collection/engines/app-1/sessions/session-full',
      },
      { kind: 'text', text: '第一段回答。' },
      { kind: 'thought', text: '整理检索结果中' },
      { kind: 'text', text: '第二段回答。' },
    ]);
  });

  it('parseFullJsonResponse 直测：路径缺失抛 UpstreamBodyError，message 不携带响应原文', async () => {
    expect(() => parseFullJsonResponse('{"unrelated": true}')).toThrowError(AdapterError);
    try {
      parseFullJsonResponse('{"unrelated": true}');
    } catch (err) {
      expect((err as AdapterError).kind).toBe('upstream_body');
      expect((err as AdapterError).message).not.toContain('unrelated');
    }
  });
});

describe('夹具 empty.txt：空响应', () => {
  it('抛 UpstreamBodyError（kind=upstream_body，502，不可重试）', async () => {
    const err = await consumeError(fixture('empty.txt'), '');

    expect(err.kind).toBe('upstream_body');
    expect(err.httpStatus).toBe(502);
    expect(err.retryable).toBe(false);
    expect(err.message).toContain('upstream');
  });
});

describe('夹具 bad-json.txt：截断/乱码 JSON', () => {
  it('抛 UpstreamBodyError，message 不含原始乱文（乱文超过 50 字符也不得出现在 message）', async () => {
    const body = fixture('bad-json.txt');
    const err = await consumeError(body, 'application/json');

    expect(err.kind).toBe('upstream_body');
    // 夹具中超过 50 字符的原始乱文片段（截断正文 + 乱码转义尾巴），不得进入 message。
    // 夹具里是字面反斜杠序列 \ufffd，测试串里写成 \\ufffd。
    const garbageRun = '"text":"回答正文在这里被上游截断，后续字节丢失，乱码尾巴：\\ufffd\\ufffd\\ufffd getData(]]';
    expect(garbageRun.length).toBeGreaterThan(50);
    expect(body).toContain(garbageRun);
    expect(err.message).not.toContain(garbageRun);
    // 原始解析异常（SyntaxError）只进 cause 供日志排查，不进 message。
    expect(err.cause).toBeInstanceOf(SyntaxError);
  });
});

describe('夹具 html-error.txt：HTML 404 页', () => {
  it('抛 UpstreamBodyError，message 含 upstream 字样、不含页面原文与令牌', async () => {
    const body = fixture('html-error.txt');
    const err = await consumeError(body, 'text/html; charset=utf-8');

    expect(err.kind).toBe('upstream_body');
    expect(err.message).toContain('upstream');
    // 页面原文（524 字符，远超 200 字符摘要窗口）不得整段进入 message。
    expect(err.message).not.toContain(body);
    expect(err.message).not.toContain("That's an error");
    // detail 顺序为「先 redact 后截断」：前 200 字符窗口内的假令牌先被替换再截断。
    expect(err.message).toBe(
      `upstream returned non-JSON response body: ${redactText(body).slice(0, 200)}`,
    );
    expect(err.message).not.toContain('ya29.fake-example');
    expect(err.message).toContain('[REDACTED]');
  });
});

describe('classifyUpstreamBody 分类规则', () => {
  it('text/event-stream 内容类型判定为 sse，优先于正文嗅探', () => {
    expect(classifyUpstreamBody('text/event-stream', '')).toBe('sse');
    expect(classifyUpstreamBody('text/event-stream; charset=utf-8', '<html>')).toBe('sse');
  });

  it('application/json 内容类型或首字符 {/[ 判定为 json_full', () => {
    expect(classifyUpstreamBody('application/json', '{"a":1}')).toBe('json_full');
    expect(classifyUpstreamBody('application/json; charset=utf-8', '')).toBe('json_full');
    expect(classifyUpstreamBody('', '{"a":1}')).toBe('json_full');
    expect(classifyUpstreamBody('text/plain', ' [1,2]')).toBe('json_full');
  });

  it('空正文判定为 empty（空白字符也视为空）', () => {
    expect(classifyUpstreamBody('', '')).toBe('empty');
    expect(classifyUpstreamBody('text/plain', '   \n  ')).toBe('empty');
  });

  it('text/html 内容类型或首字符 < 判定为 bad；其余无法识别正文回退 bad', () => {
    expect(classifyUpstreamBody('text/html; charset=utf-8', 'anything')).toBe('bad');
    expect(classifyUpstreamBody('', '<!DOCTYPE html>')).toBe('bad');
    expect(classifyUpstreamBody('text/plain', 'plain garbage')).toBe('bad');
  });
});

describe('parseAssistEvents 单事件容错', () => {
  it('JSON 解析失败的单事件安静跳过不抛，合法事件照常产出，[DONE] 跳过', async () => {
    const events = await collectInline([
      '{"answer":{"replies":[{"groundedContent":{"content":{"text":"第一"}}}]}}',
      'not-json{{',
      '{"answer":{"replies":[{"groundedContent":{"content":{"text":"第二"}}}]}}',
      '[DONE]',
      '{',
    ]);

    expect(events).toEqual([
      { kind: 'text', text: '第一' },
      { kind: 'text', text: '第二' },
    ]);
  });

  it('缺失字段安静跳过：无 replies、无 groundedContent、空文本均不产出事件', async () => {
    const events = await collectInline([
      '{"answer":{}}',
      '{"answer":{"replies":[{"unrelated":1}]}}',
      '{"answer":{"replies":[{"groundedContent":{"content":{"thought":true,"text":"思考片段"}}}]}}',
      '{"unrelated":true}',
    ]);

    expect(events).toEqual([{ kind: 'thought', text: '思考片段' }]);
  });
});

describe('makeChatChunk 与 OpenAI 分片帧', () => {
  it('输出含 id=chatcmpl-<12hex> 形态、object=chat.completion.chunk、choices[0].delta 与 finish_reason', () => {
    const chunk = makeChatChunk('chatcmpl-a1b2c3d4e5f6', 1700000000, 'ge-streamassist', {
      content: '你好',
    });

    expect(chunk.id).toMatch(/^chatcmpl-[0-9a-f]{12}$/);
    expect(chunk.object).toBe('chat.completion.chunk');
    expect(chunk.created).toBe(1700000000);
    expect(chunk.model).toBe('ge-streamassist');
    expect(chunk.choices).toHaveLength(1);
    expect(chunk.choices[0]?.index).toBe(0);
    expect(chunk.choices[0]?.delta).toEqual({ content: '你好' });
    expect(chunk.choices[0]?.finish_reason).toBeNull();
  });

  it('finishReason 缺省 null，显式 stop 原样透传', () => {
    const stop = makeChatChunk('chatcmpl-a1b2c3d4e5f6', 1, 'm', {}, 'stop');
    expect(stop.choices[0]?.finish_reason).toBe('stop');
    const plain = makeChatChunk('chatcmpl-a1b2c3d4e5f6', 1, 'm', {});
    expect(plain.choices[0]?.finish_reason).toBeNull();
  });

  it('chunkToSse 产出 data: {...} 加尾随空行的单行帧', () => {
    const chunk = makeChatChunk('chatcmpl-a1b2c3d4e5f6', 1, 'm', { content: 'hi' });
    const frame = chunkToSse(chunk);

    expect(frame.startsWith('data: ')).toBe(true);
    expect(frame.endsWith('\n\n')).toBe(true);
    // 帧体只有一行：JSON 序列化不引入额外换行（data 行、空行、串尾）。
    expect(frame.split('\n')).toHaveLength(3);
    expect(JSON.parse(frame.slice('data: '.length, -2))).toEqual(chunk);
  });

  it('doneFrame 产出固定 data: [DONE] 结尾帧', () => {
    expect(doneFrame()).toBe('data: [DONE]\n\n');
  });

  it('sseHeader 产出首帧：delta 只含 role=assistant', () => {
    const frame = sseHeader('chatcmpl-a1b2c3d4e5f6', 1700000000, 'ge-streamassist');

    expect(frame.endsWith('\n\n')).toBe(true);
    const payload = JSON.parse(frame.slice('data: '.length, -2)) as {
      id: string;
      object: string;
      choices: { delta: Record<string, unknown>; finish_reason: unknown }[];
    };
    expect(payload.id).toMatch(/^chatcmpl-[0-9a-f]{12}$/);
    expect(payload.object).toBe('chat.completion.chunk');
    expect(payload.choices[0]?.delta).toEqual({ role: 'assistant' });
    expect(payload.choices[0]?.finish_reason).toBeNull();
  });
});

describe('assembleNonStreamResponse 非流式响应', () => {
  it('object=chat.completion，message.role=assistant、content 为正文，finish_reason=stop', () => {
    const resp = assembleNonStreamResponse('chatcmpl-a1b2c3d4e5f6', 1700000000, 'ge-streamassist', '正文', '');

    expect(resp.id).toMatch(/^chatcmpl-[0-9a-f]{12}$/);
    expect(resp.object).toBe('chat.completion');
    expect(resp.model).toBe('ge-streamassist');
    expect(resp.choices[0]?.finish_reason).toBe('stop');
    expect(resp.choices[0]?.message.role).toBe('assistant');
    expect(resp.choices[0]?.message.content).toBe('正文');
  });

  it('thought 文本进 reasoning_content，不进 content；无 thought 时省略 reasoning_content', () => {
    const withThought = assembleNonStreamResponse('chatcmpl-a1b2c3d4e5f6', 1, 'm', '答案', '思考过程');
    expect(withThought.choices[0]?.message.content).toBe('答案');
    expect(withThought.choices[0]?.message.reasoning_content).toBe('思考过程');

    const withoutThought = assembleNonStreamResponse('chatcmpl-a1b2c3d4e5f6', 1, 'm', '答案', '');
    expect(withoutThought.choices[0]?.message.reasoning_content).toBeUndefined();
    expect(Object.hasOwn(withoutThought.choices[0]?.message ?? {}, 'reasoning_content')).toBe(false);
  });

  it('GE v1 无 token 数据：响应不含 usage 字段', () => {
    const resp = assembleNonStreamResponse('chatcmpl-a1b2c3d4e5f6', 1, 'm', '答案', '');
    expect(Object.hasOwn(resp, 'usage')).toBe(false);
  });
});
