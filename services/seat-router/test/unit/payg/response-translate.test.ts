import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { GeminiStreamTranslator, mapFinishReason, translateGenerateContentResponse } from '../../../src/payg/response-translate.js';
import { PaygProviderError } from '../../../src/payg/provider-types.js';
import type { PaygStreamChunk } from '../../../src/payg/provider-types.js';

/**
 * response-translate 单测（add-payg-fallback-guard tasks 2.4）：Gemini JSON/SSE →
 * OpenAI chat 形态的纯函数翻译。非流式与流式均以 test/fixtures/payg/ 下的最小夹具
 * 驱动，逐字段断言；夹具不含真实 key 与真实项目数字 ID。
 */

/** 读取 payg 夹具原文（test/unit/payg → test/fixtures/payg）。 */
function readFixture(name: string): string {
  return readFileSync(new URL(`../../fixtures/payg/${name}`, import.meta.url), 'utf-8');
}

/** 解析 SSE 夹具：取 data: 行的 JSON 载荷（Gemini alt=sse 每帧一个完整响应，无 [DONE]）。 */
function parseSseFixture(name: string): unknown[] {
  return readFixture(name)
    .split('\n\n')
    .flatMap((event) => event.split('\n'))
    .filter((line) => line.startsWith('data: '))
    .map((line) => JSON.parse(line.slice('data: '.length)) as unknown);
}

describe('translateGenerateContentResponse — fixture-driven field mapping', () => {
  it('maps text-completion.json to message content, finish_reason and usage', () => {
    const payload: unknown = JSON.parse(readFixture('text-completion.json'));
    const response = translateGenerateContentResponse(payload);
    expect(response).toEqual({
      content: 'Hello from Gemini.',
      toolCalls: [],
      finishReason: 'stop',
      usage: { promptTokens: 12, candidatesTokens: 21, thoughtsTokens: null, cachedTokens: null, totalTokens: 33 },
      usageMissing: false,
    });
  });

  it('maps tool-call.json to synthesized OpenAI tool_calls', () => {
    const payload: unknown = JSON.parse(readFixture('tool-call.json'));
    const response = translateGenerateContentResponse(payload);
    expect(response.content).toBeNull();
    expect(response.finishReason).toBe('stop');
    expect(response.toolCalls).toEqual([
      {
        id: 'call_get_weather_0',
        name: 'get_weather',
        argumentsJson: '{"city":"Paris","unit":"celsius"}',
      },
    ]);
  });

  it('maps all five usage fields from usage-thoughts-cached.json', () => {
    const payload: unknown = JSON.parse(readFixture('usage-thoughts-cached.json'));
    const response = translateGenerateContentResponse(payload);
    expect(response.usageMissing).toBe(false);
    expect(response.usage).toEqual({
      promptTokens: 100,
      candidatesTokens: 30,
      thoughtsTokens: 17,
      cachedTokens: 40,
      totalTokens: 147,
    });
  });

  it('maps blocked-empty-candidates.json to a content_filter terminal state', () => {
    const payload: unknown = JSON.parse(readFixture('blocked-empty-candidates.json'));
    const response = translateGenerateContentResponse(payload);
    expect(response.content).toBeNull();
    expect(response.finishReason).toBe('content_filter');
    expect(response.usageMissing).toBe(false);
    expect(response.usage).toEqual({
      promptTokens: 9,
      candidatesTokens: 0,
      thoughtsTokens: null,
      cachedTokens: null,
      totalTokens: 9,
    });
  });
});

describe('translateGenerateContentResponse — honest usage and structure anomalies', () => {
  it('marks usageMissing when usageMetadata is absent (never fakes zeros)', () => {
    const response = translateGenerateContentResponse({
      candidates: [{ content: { parts: [{ text: 'hi' }] }, finishReason: 'STOP' }],
    });
    expect(response.usage).toBeNull();
    expect(response.usageMissing).toBe(true);
  });

  it('keeps null for individual missing counters inside a present usageMetadata', () => {
    const response = translateGenerateContentResponse({
      candidates: [{ content: { parts: [{ text: 'hi' }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 5 },
    });
    expect(response.usageMissing).toBe(false);
    expect(response.usage).toEqual({
      promptTokens: 5,
      candidatesTokens: null,
      thoughtsTokens: null,
      cachedTokens: null,
      totalTokens: null,
    });
  });

  it('ignores negative and non-numeric counters instead of trusting them', () => {
    const response = translateGenerateContentResponse({
      candidates: [{ content: { parts: [{ text: 'hi' }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: -3, totalTokenCount: 'many' },
    });
    expect(response.usage).toEqual({
      promptTokens: null,
      candidatesTokens: null,
      thoughtsTokens: null,
      cachedTokens: null,
      totalTokens: null,
    });
  });

  it('throws provider_error for a non-object payload', () => {
    expect(() => translateGenerateContentResponse('not an object')).toThrow(PaygProviderError);
    expect(() => translateGenerateContentResponse([1, 2])).toThrow(PaygProviderError);
    try {
      translateGenerateContentResponse(42);
      expect.unreachable('should have thrown');
    } catch (error) {
      expect((error as PaygProviderError).resultClass).toBe('provider_error');
    }
  });

  it('throws provider_error when there are no candidates and no block reason', () => {
    try {
      translateGenerateContentResponse({});
      expect.unreachable('should have thrown');
    } catch (error) {
      expect((error as PaygProviderError).resultClass).toBe('provider_error');
      expect((error as PaygProviderError).message).toContain('no candidates');
    }
  });
});

describe('mapFinishReason — bounded mapping', () => {
  it('maps the documented Gemini finish reasons onto OpenAI finish_reason values', () => {
    expect(mapFinishReason('STOP')).toBe('stop');
    expect(mapFinishReason('MAX_TOKENS')).toBe('length');
    expect(mapFinishReason('SAFETY')).toBe('content_filter');
    expect(mapFinishReason('RECITATION')).toBe('content_filter');
    expect(mapFinishReason('OTHER')).toBe('content_filter');
    expect(mapFinishReason('MALFORMED_FUNCTION_CALL')).toBe('tool_calls');
  });

  it('defaults unknown and missing values to stop', () => {
    expect(mapFinishReason('SOME_FUTURE_REASON')).toBe('stop');
    expect(mapFinishReason(undefined)).toBe('stop');
    expect(mapFinishReason(7)).toBe('stop');
  });
});

describe('GeminiStreamTranslator — fixture-driven chunk sequences', () => {
  it('translates stream-text.sse into text deltas, a finish chunk and a trailing usage chunk', () => {
    const translator = new GeminiStreamTranslator();
    const chunks = parseSseFixture('stream-text.sse').flatMap((frame) => translator.translateFrame(frame));
    // Gemini 每帧都带 usageMetadata：一帧拆出「内容分片 + usage 分片」，下游取最后一个 usage。
    expect(chunks).toEqual([
      { kind: 'text', delta: 'Hello' },
      {
        kind: 'usage',
        usage: { promptTokens: 12, candidatesTokens: 6, thoughtsTokens: null, cachedTokens: null, totalTokens: 18 },
        usageMissing: false,
      },
      { kind: 'text', delta: ' from Gemini.' },
      {
        kind: 'usage',
        usage: { promptTokens: 12, candidatesTokens: 19, thoughtsTokens: null, cachedTokens: null, totalTokens: 31 },
        usageMissing: false,
      },
      { kind: 'finish', finishReason: 'stop' },
      {
        kind: 'usage',
        usage: { promptTokens: 12, candidatesTokens: 19, thoughtsTokens: 5, cachedTokens: 8, totalTokens: 44 },
        usageMissing: false,
      },
    ]);
  });

  it('translates stream-tool-call.sse into a tool_call chunk, finish and usage', () => {
    const translator = new GeminiStreamTranslator();
    const chunks = parseSseFixture('stream-tool-call.sse').flatMap((frame) => translator.translateFrame(frame));
    expect(chunks).toEqual([
      { kind: 'tool_call', toolCall: { id: 'call_get_weather_0', name: 'get_weather', argumentsJson: '{"city":"Paris"}' } },
      { kind: 'finish', finishReason: 'stop' },
      {
        kind: 'usage',
        usage: { promptTokens: 45, candidatesTokens: 9, thoughtsTokens: null, cachedTokens: null, totalTokens: 54 },
        usageMissing: false,
      },
    ]);
  });

  it('carries thoughts and cached token counters on the usage chunks of stream-thoughts-cached.sse', () => {
    const translator = new GeminiStreamTranslator();
    const chunks = parseSseFixture('stream-thoughts-cached.sse').flatMap((frame) => translator.translateFrame(frame));
    const usageChunks = chunks.filter((chunk): chunk is Extract<PaygStreamChunk, { kind: 'usage' }> => chunk.kind === 'usage');
    expect(usageChunks).toHaveLength(2);
    expect(usageChunks[1]?.usage).toEqual({
      promptTokens: 100,
      candidatesTokens: 30,
      thoughtsTokens: 17,
      cachedTokens: 40,
      totalTokens: 187,
    });
  });

  it('produces a content_filter terminal chunk for stream-blocked.sse', () => {
    const translator = new GeminiStreamTranslator();
    const chunks = parseSseFixture('stream-blocked.sse').flatMap((frame) => translator.translateFrame(frame));
    expect(chunks).toEqual([
      { kind: 'finish', finishReason: 'content_filter' },
      {
        kind: 'usage',
        usage: { promptTokens: 9, candidatesTokens: null, thoughtsTokens: null, cachedTokens: null, totalTokens: 9 },
        usageMissing: false,
      },
    ]);
  });

  it('keeps synthesized tool call ids unique across frames of one stream', () => {
    const translator = new GeminiStreamTranslator();
    const frame1 = { candidates: [{ content: { parts: [{ functionCall: { name: 'pick', args: {} } }] } }] };
    const frame2 = { candidates: [{ content: { parts: [{ functionCall: { name: 'pick', args: { n: 1 } } }] } }] };
    const chunks = [...translator.translateFrame(frame1), ...translator.translateFrame(frame2)];
    expect(chunks).toEqual([
      { kind: 'tool_call', toolCall: { id: 'call_pick_0', name: 'pick', argumentsJson: '{}' } },
      { kind: 'tool_call', toolCall: { id: 'call_pick_1', name: 'pick', argumentsJson: '{"n":1}' } },
    ]);
  });

  it('ignores malformed frames instead of forwarding them', () => {
    const translator = new GeminiStreamTranslator();
    expect(translator.translateFrame('garbage')).toEqual([]);
    expect(translator.translateFrame(3)).toEqual([]);
    expect(translator.translateFrame({})).toEqual([]);
  });
});
