import { describe, expect, it } from 'vitest';

import { buildGenerateContentBody, resolveMappedModel } from '../../../src/payg/request-translate.js';
import { PaygProviderError } from '../../../src/payg/provider-types.js';
import type { CanonicalPaygRequest } from '../../../src/payg/provider-types.js';

/**
 * request-translate 单测（add-payg-fallback-guard tasks 2.2）：OpenAI 请求面 → Gemini
 * generateContent body 的纯函数翻译。全部内联夹具，不起网络。
 */

/** 构造规范化请求（可逐字段覆盖）。 */
function makeReq(overrides: Partial<CanonicalPaygRequest> = {}): CanonicalPaygRequest {
  return {
    modelPattern: 'gemini-2.5-flash',
    requestedModel: 'gemini-2.5-flash',
    modelMap: { 'gemini-2.5-flash': 'gemini-2.5-flash' },
    messages: [{ role: 'user', content: 'hi' }],
    stream: false,
    generation: {},
    ...overrides,
  };
}

describe('resolveMappedModel', () => {
  it('prefers the internal pattern key over the requested model', () => {
    const mapped = resolveMappedModel(
      { 'gemini-2.5-flash': 'gemini-2.5-flash-002', 'client-name': 'gemini-2.0-flash' },
      'gemini-2.5-flash',
      'client-name',
    );
    expect(mapped).toBe('gemini-2.5-flash-002');
  });

  it('falls back to the requested model when the pattern is not a key', () => {
    const mapped = resolveMappedModel(
      { 'client-name': 'gemini-2.0-flash' },
      'gemini-2.5-flash',
      'client-name',
    );
    expect(mapped).toBe('gemini-2.0-flash');
  });

  it('rejects unmapped models with invalid_request', () => {
    try {
      resolveMappedModel({ 'gemini-2.5-flash': 'gemini-2.5-flash-002' }, 'other-pattern', 'unmapped-model');
      expect.unreachable('resolveMappedModel should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(PaygProviderError);
      const paygError = error as PaygProviderError;
      expect(paygError.resultClass).toBe('invalid_request');
      // 错误消息含内部 pattern（平台配置值），不含客户端原始模型串。
      expect(paygError.message).toContain('other-pattern');
      expect(paygError.message).not.toContain('unmapped-model');
    }
  });

  it('rejects map targets that violate the allowed model name pattern', () => {
    for (const badTarget of ['Gemini-2.5-Flash', 'models/gemini', 'gemini_2.5', 'gemini/../../evil', '']) {
      try {
        resolveMappedModel({ 'gemini-2.5-flash': badTarget }, 'gemini-2.5-flash', 'gemini-2.5-flash');
        expect.unreachable(`target ${badTarget} should have been rejected`);
      } catch (error) {
        expect(error).toBeInstanceOf(PaygProviderError);
        expect((error as PaygProviderError).resultClass).toBe('invalid_request');
      }
    }
  });

  it('does not read prototype-chain keys of the map', () => {
    // 'constructor' 等原型链键不可当映射键：hasOwnProperty 判存在，未命中必须拒绝。
    expect(() => resolveMappedModel({}, 'constructor', 'constructor')).toThrow(PaygProviderError);
    expect(() => resolveMappedModel({}, '__proto__', 'toString')).toThrow(PaygProviderError);
  });
});

describe('buildGenerateContentBody — plain text and multi-turn', () => {
  it('translates a plain user message to contents with a text part', () => {
    const { body, droppedFields } = buildGenerateContentBody(
      makeReq({ messages: [{ role: 'user', content: '你好' }] }),
    );
    expect(droppedFields).toEqual([]);
    expect(body).toEqual({ contents: [{ role: 'user', parts: [{ text: '你好' }] }] });
  });

  it('maps assistant role to model and keeps turn order', () => {
    const { body, droppedFields } = buildGenerateContentBody(
      makeReq({
        messages: [
          { role: 'user', content: 'first' },
          { role: 'assistant', content: 'second' },
          { role: 'user', content: 'third' },
        ],
      }),
    );
    expect(droppedFields).toEqual([]);
    expect(body.contents).toEqual([
      { role: 'user', parts: [{ text: 'first' }] },
      { role: 'model', parts: [{ text: 'second' }] },
      { role: 'user', parts: [{ text: 'third' }] },
    ]);
  });

  it('merges system messages into systemInstruction and keeps them out of contents', () => {
    const { body, droppedFields } = buildGenerateContentBody(
      makeReq({
        messages: [
          { role: 'system', content: 'rule one' },
          { role: 'developer', content: 'rule two' },
          { role: 'user', content: 'hi' },
        ],
      }),
    );
    expect(droppedFields).toEqual([]);
    expect(body.systemInstruction).toEqual({ parts: [{ text: 'rule one' }, { text: 'rule two' }] });
    const contents = body.contents as { role: string }[];
    expect(contents).toHaveLength(1);
    expect(contents[0]?.role).toBe('user');
  });

  it('translates OpenAI content part arrays and drops unsupported part types', () => {
    const { body, droppedFields } = buildGenerateContentBody(
      makeReq({
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'look at this' },
              { type: 'image_url', image_url: { url: 'https://example.invalid/a.png' } },
            ],
          },
        ],
      }),
    );
    expect(droppedFields).toEqual(['messages[0].content[1].type']);
    expect(body.contents).toEqual([{ role: 'user', parts: [{ text: 'look at this' }] }]);
    // 被丢弃的 part 绝不残留进请求体。
    expect(JSON.stringify(body)).not.toContain('image_url');
    expect(JSON.stringify(body)).not.toContain('example.invalid');
  });
});

describe('buildGenerateContentBody — tool calls and results', () => {
  it('translates assistant tool_calls into functionCall parts', () => {
    const { body, droppedFields } = buildGenerateContentBody(
      makeReq({
        messages: [
          { role: 'user', content: 'weather in Paris?' },
          {
            role: 'assistant',
            content: null,
            tool_calls: [
              { id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Paris"}' } },
            ],
          },
        ],
      }),
    );
    expect(droppedFields).toEqual([]);
    expect(body.contents).toEqual([
      { role: 'user', parts: [{ text: 'weather in Paris?' }] },
      { role: 'model', parts: [{ functionCall: { name: 'get_weather', args: { city: 'Paris' } } }] },
    ]);
  });

  it('attaches tool results as functionResponse parts keyed by the call id', () => {
    const { body, droppedFields } = buildGenerateContentBody(
      makeReq({
        messages: [
          {
            role: 'assistant',
            tool_calls: [
              { id: 'call_abc', type: 'function', function: { name: 'get_weather', arguments: '{}' } },
            ],
          },
          { role: 'tool', tool_call_id: 'call_abc', content: '{"temp_c":18,"sky":"clear"}' },
        ],
      }),
    );
    expect(droppedFields).toEqual([]);
    expect(body.contents).toEqual([
      { role: 'model', parts: [{ functionCall: { name: 'get_weather', args: {} } }] },
      {
        role: 'user',
        parts: [{ functionResponse: { name: 'get_weather', response: { temp_c: 18, sky: 'clear' } } }],
      },
    ]);
  });

  it('wraps non-object tool results in a result envelope instead of failing', () => {
    const { body, droppedFields } = buildGenerateContentBody(
      makeReq({
        messages: [
          {
            role: 'assistant',
            tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'ping', arguments: '{}' } }],
          },
          { role: 'tool', tool_call_id: 'call_1', content: 'plain text answer' },
        ],
      }),
    );
    expect(droppedFields).toEqual([]);
    expect(body.contents).toEqual([
      { role: 'model', parts: [{ functionCall: { name: 'ping', args: {} } }] },
      { role: 'user', parts: [{ functionResponse: { name: 'ping', response: { result: 'plain text answer' } } }] },
    ]);
  });

  it('drops dangling tool results and malformed tool call arguments with field paths', () => {
    const { body, droppedFields } = buildGenerateContentBody(
      makeReq({
        messages: [
          { role: 'tool', tool_call_id: 'call_unknown', content: '{}' },
          {
            role: 'assistant',
            tool_calls: [{ id: 'call_2', type: 'function', function: { name: 'broken', arguments: '{not json' } }],
          },
        ],
      }),
    );
    expect(droppedFields).toEqual(['messages[0].tool_call_id', 'messages[1].tool_calls[0].arguments']);
    expect(body.contents).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain('not json');
  });
});

describe('buildGenerateContentBody — tools and generation config whitelist', () => {
  it('translates function tools into functionDeclarations', () => {
    const { body, droppedFields } = buildGenerateContentBody(
      makeReq({
        tools: [
          {
            type: 'function',
            function: {
              name: 'get_weather',
              description: 'look up weather',
              parameters: { type: 'object', properties: { city: { type: 'string' } } },
            },
          },
        ],
      }),
    );
    expect(droppedFields).toEqual([]);
    expect(body.tools).toEqual([
      {
        functionDeclarations: [
          {
            name: 'get_weather',
            description: 'look up weather',
            parameters: { type: 'object', properties: { city: { type: 'string' } } },
          },
        ],
      },
    ]);
  });

  it('drops non-function tools and records the field path', () => {
    const { body, droppedFields } = buildGenerateContentBody(
      makeReq({
        tools: [
          { type: 'web_search' },
          { type: 'function', function: { name: 'ok_tool' } },
        ],
      }),
    );
    expect(droppedFields).toEqual(['tools[0].type']);
    expect(body.tools).toEqual([{ functionDeclarations: [{ name: 'ok_tool' }] }]);
  });

  it('maps the four whitelisted generation params onto generationConfig', () => {
    const { body, droppedFields } = buildGenerateContentBody(
      makeReq({
        generation: { temperature: 0.4, maxTokens: 512, topP: 0.9, stop: 'END' },
      }),
    );
    expect(droppedFields).toEqual([]);
    expect(body.generationConfig).toEqual({ temperature: 0.4, maxOutputTokens: 512, topP: 0.9, stopSequences: ['END'] });
  });

  it('accepts stop as a list and drops malformed generation values', () => {
    const { body, droppedFields } = buildGenerateContentBody(
      makeReq({
        generation: {
          stop: ['A', 'B'],
          temperature: Number.NaN,
          maxTokens: 0,
          topP: Number.POSITIVE_INFINITY,
        },
      }),
    );
    expect(droppedFields).toEqual(['generation.temperature', 'generation.maxTokens', 'generation.topP']);
    expect(body.generationConfig).toEqual({ stopSequences: ['A', 'B'] });
  });
});

describe('buildGenerateContentBody — defensive shapes', () => {
  it('drops unknown roles and non-object messages without leaking content', () => {
    const { body, droppedFields } = buildGenerateContentBody(
      makeReq({
        messages: [
          { role: 'alien', content: 'mysterious' },
          'a bare string message',
        ],
      }),
    );
    expect(droppedFields).toEqual(['messages[0].role', 'messages[1]']);
    expect(body.contents).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain('mysterious');
  });

  it('omits optional sections entirely when there is nothing to emit', () => {
    const { body } = buildGenerateContentBody(makeReq());
    expect(Object.keys(body)).toEqual(['contents']);
  });
});
