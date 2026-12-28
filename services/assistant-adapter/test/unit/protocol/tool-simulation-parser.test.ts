/**
 * 工具调用块解析单元测试（add-adapter-tool-simulation design D1/D7）。
 * 语料级分类断言在 tool-simulation-corpus.test.ts；本文件聚焦单点行为：
 * adapter id 签发、reason 逐枚举、toolName 附带、arguments 缺省归一。
 */
import { describe, expect, it } from 'vitest';

import {
  ADAPTER_CALL_ID_PATTERN,
  MAX_CALL_ARGUMENTS_BYTES,
  MAX_CALLS_PER_BLOCK,
} from '../../../src/protocol/tool-simulation/grammar.js';
import {
  generateAdapterCallId,
  validateToolCallPayload,
} from '../../../src/protocol/tool-simulation/parse.js';

const DECLARED = new Set(['get_weather', 'read_file']);

/** 单调用块的 payload 文本。 */
function payloadOf(name: string, args: unknown = {}): string {
  return JSON.stringify({ calls: [{ name, arguments: args }] });
}

describe('generateAdapterCallId', () => {
  it('形态恒为 call_jup_+12 位小写 hex，且连续签发不重复', () => {
    const seen = new Set<string>();
    for (let index = 0; index < 64; index += 1) {
      const id = generateAdapterCallId();
      expect(id).toMatch(ADAPTER_CALL_ID_PATTERN);
      seen.add(id);
    }
    expect(seen.size).toBe(64);
  });
});

describe('validateToolCallPayload 拒绝清单（reason 逐枚举）', () => {
  it('malformed_json：JSON.parse 失败', () => {
    expect(validateToolCallPayload('{"calls":[', DECLARED)).toEqual({ ok: false, reason: 'malformed_json' });
  });

  it('malformed_json：顶层非对象（数组/标量）', () => {
    expect(validateToolCallPayload('[1]', DECLARED)).toEqual({ ok: false, reason: 'malformed_json' });
    expect(validateToolCallPayload('"s"', DECLARED)).toEqual({ ok: false, reason: 'malformed_json' });
  });

  it('malformed_json：calls 缺失/非数组/空数组', () => {
    expect(validateToolCallPayload('{}', DECLARED)).toEqual({ ok: false, reason: 'malformed_json' });
    expect(validateToolCallPayload('{"calls":"x"}', DECLARED)).toEqual({ ok: false, reason: 'malformed_json' });
    expect(validateToolCallPayload('{"calls":[]}', DECLARED)).toEqual({ ok: false, reason: 'malformed_json' });
  });

  it('malformed_json：单项非对象', () => {
    expect(validateToolCallPayload('{"calls":["get_weather"]}', DECLARED)).toEqual({
      ok: false,
      reason: 'malformed_json',
    });
  });

  it('too_many_calls：超过 MAX_CALLS_PER_BLOCK', () => {
    const calls = Array.from({ length: MAX_CALLS_PER_BLOCK + 1 }, () => ({ name: 'get_weather' }));
    expect(validateToolCallPayload(JSON.stringify({ calls }), DECLARED)).toEqual({
      ok: false,
      reason: 'too_many_calls',
    });
  });

  it('unknown_tool：未声明工具名，附带 toolName 原文', () => {
    const result = validateToolCallPayload(payloadOf('not_declared'), DECLARED);
    expect(result).toEqual({ ok: false, reason: 'unknown_tool', toolName: 'not_declared' });
  });

  it('unknown_tool：name 缺失或非字符串（无 toolName 附加）', () => {
    expect(validateToolCallPayload('{"calls":[{"arguments":{}}]}', DECLARED)).toEqual({
      ok: false,
      reason: 'unknown_tool',
    });
    expect(validateToolCallPayload('{"calls":[{"name":42}]}', DECLARED)).toEqual({
      ok: false,
      reason: 'unknown_tool',
    });
  });

  it('arguments_not_object：字符串/数字/数组/null', () => {
    for (const args of ['"x"', '42', '[1]', 'null']) {
      const payload = `{"calls":[{"name":"get_weather","arguments":${args}}]}`;
      expect(validateToolCallPayload(payload, DECLARED)).toEqual({ ok: false, reason: 'arguments_not_object' });
    }
  });

  it('oversized_call：arguments 序列化超 MAX_CALL_ARGUMENTS_BYTES', () => {
    const payload = payloadOf('get_weather', { blob: 'X'.repeat(MAX_CALL_ARGUMENTS_BYTES) });
    expect(validateToolCallPayload(payload, DECLARED)).toEqual({ ok: false, reason: 'oversized_call' });
  });
});

describe('validateToolCallPayload 成功路径', () => {
  it('每个调用拿到 adapter 签发的 call_jup_ id，模型给的 id 被忽略', () => {
    const payload = JSON.stringify({
      calls: [
        { id: 'call_model_0001', name: 'get_weather', arguments: { city: '北京' } },
        { name: 'read_file' },
      ],
    });
    const result = validateToolCallPayload(payload, DECLARED);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.calls).toHaveLength(2);
    expect(result.calls[0]?.id).toMatch(ADAPTER_CALL_ID_PATTERN);
    expect(result.calls[0]?.name).toBe('get_weather');
    expect(result.calls[0]?.arguments).toEqual({ city: '北京' });
    expect(result.calls[1]?.id).toMatch(ADAPTER_CALL_ID_PATTERN);
    // arguments 缺省归一为空对象。
    expect(result.calls[1]?.arguments).toEqual({});
    // 两个 id 互不相同。
    expect(result.calls[0]?.id).not.toBe(result.calls[1]?.id);
  });

  it('恰好达到上限的调用数与字节数仍通过', () => {
    // arguments 序列化 = JSON.stringify(对象)，包装 {"blob":""} 占 11 字节，
    // X 数量按上限动态对齐，恰好等于 MAX_CALL_ARGUMENTS_BYTES。
    const wrapperBytes = Buffer.byteLength(JSON.stringify({ blob: '' }), 'utf8');
    const boundaryPayload = payloadOf('get_weather', {
      blob: 'X'.repeat(MAX_CALL_ARGUMENTS_BYTES - wrapperBytes),
    });
    expect(validateToolCallPayload(boundaryPayload, DECLARED).ok).toBe(true);
    const maxCalls = Array.from({ length: MAX_CALLS_PER_BLOCK }, () => ({ name: 'get_weather' }));
    expect(validateToolCallPayload(JSON.stringify({ calls: maxCalls }), DECLARED).ok).toBe(true);
  });
});
