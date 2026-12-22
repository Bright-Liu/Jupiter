/**
 * 稳定会话键单元测试（Task 6 Step 1）。
 *
 * 断言口径来自 task-6-brief.md、契约 §6.2「粘滞键」与裁决：
 * - 显式会话标识与无显式走不同摘要源（explicit / derived），键不同；
 * - messages 冗余字段（name、tool_call_id、多余空 assistant 消息）与
 *   首条 user 之后的内容变化不改变会话键（经 parseChatRequest 链路验证）；
 * - system 与首条 user 的内部空白差异（换行 vs 空格）键不变；
 * - systemPrompt 为 null 与空串同键（摘要 parts 元素数恒定）；
 * - caller 隔离：相同提示词、不同 caller 键不同；
 * - callerId 非法抛 AdapterError(kind='invalid_request') 且 errorClass
 *   细分为 invalid_caller_id，message 不含 callerId 原文；
 * - 返回对象键集合精确为 sessionKey 与 digestSource，不含正文。
 */
import { buildStickyKey, computeSessionDigest } from '@jupiter/contracts';
import { describe, expect, it } from 'vitest';

import type { AdapterConfig } from '../../src/config.js';
import { AdapterError } from '../../src/errors.js';
import { extractDigestInputs, parseChatRequest } from '../../src/protocol/openai-request.js';
import { normalizeForDigest, resolveSessionKey } from '../../src/session/session-key.js';

/** 测试用配置：parseChatRequest 只消费 modelMap。 */
function testConfig(): AdapterConfig {
  return {
    port: 0,
    projectId: 'proj',
    location: 'global',
    appId: 'app',
    assistantId: 'default_assistant',
    upstreamTimeoutMs: 300000,
    maxRetries: 1,
    modelMap: { 'ge-streamassist': '' },
    bearerToken: null,
  };
}

/** 经完整链路（parseChatRequest → extractDigestInputs → resolveSessionKey）求会话键。 */
function keyFromChatBody(body: unknown, callerId: string): { sessionKey: string; digestSource: string } {
  const req = parseChatRequest(body, testConfig());
  const inputs = extractDigestInputs(req);
  return resolveSessionKey({
    callerId,
    explicitSessionId: req.explicitSessionId,
    systemPrompt: inputs.systemPrompt,
    firstUserMessage: inputs.firstUserMessage,
  });
}

describe('normalizeForDigest', () => {
  it('把连续空白折叠为单空格并 trim 首尾', () => {
    expect(normalizeForDigest('  你好，\n\t 世界  ')).toBe('你好， 世界');
  });

  it('空串与纯空白归一为空串', () => {
    expect(normalizeForDigest('')).toBe('');
    expect(normalizeForDigest(' \n\t ')).toBe('');
  });
});

describe('resolveSessionKey 显式与派生分支', () => {
  const base = {
    callerId: 'caller-a',
    systemPrompt: '你是坐席助手',
    firstUserMessage: '查一下订单',
  };

  it('显式 user=a1 走 explicit 摘要源，键为 sticky:caller:{digest([a1])}', () => {
    const result = resolveSessionKey({ ...base, explicitSessionId: 'a1' });

    expect(result.digestSource).toBe('explicit');
    expect(result.sessionKey).toBe(buildStickyKey('caller-a', computeSessionDigest(['a1'])));
  });

  it('无显式标识走 derived 摘要源，摘要输入为规范化后的 system 与首条 user', () => {
    const result = resolveSessionKey({ ...base, explicitSessionId: null });

    expect(result.digestSource).toBe('derived');
    expect(result.sessionKey).toBe(
      buildStickyKey('caller-a', computeSessionDigest(['你是坐席助手', '查一下订单'])),
    );
  });

  it('显式与无显式时摘要源不同，会话键也不同', () => {
    const explicit = resolveSessionKey({ ...base, explicitSessionId: 'a1' });
    const derived = resolveSessionKey({ ...base, explicitSessionId: null });

    expect(explicit.digestSource).not.toBe(derived.digestSource);
    expect(explicit.sessionKey).not.toBe(derived.sessionKey);
  });

  it('返回对象键集合精确为 sessionKey 与 digestSource，不含正文', () => {
    const explicit = resolveSessionKey({ ...base, explicitSessionId: 'a1' });
    const derived = resolveSessionKey({ ...base, explicitSessionId: null });

    expect(Object.keys(explicit).sort()).toEqual(['digestSource', 'sessionKey']);
    expect(Object.keys(derived).sort()).toEqual(['digestSource', 'sessionKey']);
  });

  it('explicitSessionId 非键组件（含分隔符）时按 brief「合法时」语义回退 derived 分支', () => {
    const result = resolveSessionKey({ ...base, explicitSessionId: 'a:1' });

    expect(result.digestSource).toBe('derived');
  });
});

describe('会话键对 messages 冗余变化不敏感（经 parseChatRequest 链路）', () => {
  const bodyA = {
    model: 'ge-streamassist',
    messages: [
      { role: 'system', content: '你是坐席助手' },
      { role: 'user', content: '查一下订单' },
    ],
  };

  it('加 name、tool_call_id、多余空 assistant 消息（非首条）与后续大改内容后键不变', () => {
    const bodyB = {
      model: 'ge-streamassist',
      messages: [
        { role: 'system', content: '你是坐席助手', name: 'system_prompt_v1' },
        { role: 'user', content: '查一下订单', name: 'web-client' },
        { role: 'assistant', content: null, tool_call_id: 'call_01' },
        { role: 'assistant', content: '' },
        { role: 'assistant', content: '中间过程的回复文本，内容大改' },
        { role: 'user', content: '完全不同的后续消息内容' },
      ],
    };

    const a = keyFromChatBody(bodyA, 'caller-a');
    const b = keyFromChatBody(bodyB, 'caller-a');

    expect(b.digestSource).toBe('derived');
    expect(b.sessionKey).toBe(a.sessionKey);
  });
});

describe('内部空白差异不影响会话键', () => {
  const base = { callerId: 'caller-a', explicitSessionId: null };

  it('system 与首条 user 内部用换行还是空格分隔，键一致', () => {
    const multiline = resolveSessionKey({
      ...base,
      systemPrompt: '你是坐席助手\n负责订单与售后',
      firstUserMessage: '查一下\n订单状态',
    });
    const singleLine = resolveSessionKey({
      ...base,
      systemPrompt: '你是坐席助手 负责订单与售后',
      firstUserMessage: '查一下 订单状态',
    });

    expect(multiline.digestSource).toBe('derived');
    expect(singleLine.sessionKey).toBe(multiline.sessionKey);
  });

  it('systemPrompt 为 null 与空串同键：摘要 parts 元素数恒定，空串参与哈希', () => {
    const withoutSystem = resolveSessionKey({
      ...base,
      systemPrompt: null,
      firstUserMessage: '查一下订单',
    });
    const emptySystem = resolveSessionKey({
      ...base,
      systemPrompt: '',
      firstUserMessage: '查一下订单',
    });

    expect(emptySystem.digestSource).toBe('derived');
    expect(emptySystem.sessionKey).toBe(withoutSystem.sessionKey);
  });
});

describe('caller 隔离', () => {
  const prompts = {
    explicitSessionId: null as string | null,
    systemPrompt: '你是坐席助手',
    firstUserMessage: '查一下订单',
  };

  it('两个 caller 相同提示词与首条消息，派生键不同且各含自身 caller 段', () => {
    const a = resolveSessionKey({ callerId: 'caller-a', ...prompts });
    const b = resolveSessionKey({ callerId: 'caller-b', ...prompts });

    expect(a.digestSource).toBe('derived');
    expect(b.digestSource).toBe('derived');
    expect(a.sessionKey).not.toBe(b.sessionKey);
    expect(a.sessionKey.startsWith('sticky:caller-a:')).toBe(true);
    expect(b.sessionKey.startsWith('sticky:caller-b:')).toBe(true);
  });

  it('显式会话标识同样按 caller 隔离', () => {
    const a = resolveSessionKey({ ...prompts, callerId: 'caller-a', explicitSessionId: 'a1' });
    const b = resolveSessionKey({ ...prompts, callerId: 'caller-b', explicitSessionId: 'a1' });

    expect(a.digestSource).toBe('explicit');
    expect(b.digestSource).toBe('explicit');
    expect(a.sessionKey).not.toBe(b.sessionKey);
  });
});

describe('callerId 非法', () => {
  it('caller_id 含冒号时抛 invalid_request，errorClass 细分 invalid_caller_id，message 不含原文', () => {
    let caught: unknown;
    try {
      resolveSessionKey({
        callerId: 'new-api:tenant-9',
        explicitSessionId: 'a1',
        systemPrompt: null,
        firstUserMessage: '查一下订单',
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(AdapterError);
    const err = caught as AdapterError;
    expect(err.kind).toBe('invalid_request');
    expect(err.errorClass).toBe('invalid_caller_id');
    expect(err.httpStatus).toBe(400);
    expect(err.retryable).toBe(false);
    expect(err.message).not.toContain('new-api:tenant-9');
    expect(err.message).not.toContain('tenant-9');
  });

  it('空串与非键组件字符同样按 invalid_request 拒绝', () => {
    for (const callerId of ['', 'caller/x', 'caller x']) {
      expect(() =>
        resolveSessionKey({
          callerId,
          explicitSessionId: null,
          systemPrompt: null,
          firstUserMessage: '查一下订单',
        }),
      ).toThrow(AdapterError);
    }
  });
});
