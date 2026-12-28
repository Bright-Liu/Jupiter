import { describe, expect, it } from 'vitest';

import { AppError } from '../../../src/errors.js';
import {
  DEFAULT_ANTHROPIC_VERSION,
  SUPPORTED_ANTHROPIC_VERSIONS,
  guardAnthropicVersion,
  guardMaxTokens,
  guardSamplingParams,
  toCanonicalMessages,
  type AnthropicMessagesBody,
} from '../../../src/routes/anthropic-translate.js';

/**
 * Anthropic → canonical 纯转换黄金向量（add-anthropic-messages-api tasks.md 2.2/2.3，
 * design D3/D4/D5）：system 提升、content 拼接、工具占位逐字快照、thinking 丢弃、
 * 不可降级块拒绝、守卫与版本裁决。全部虚构文本，不含真实对话。
 */

function bodyOf(overrides: Partial<AnthropicMessagesBody>): AnthropicMessagesBody {
  return {
    model: 'claude-sonnet-x',
    messages: [{ role: 'user', content: '你好' }],
    max_tokens: 128,
    ...overrides,
  };
}

function expectInvalidRequest(run: () => unknown, messageIncludes?: string): void {
  try {
    run();
    expect.fail('expected invalid_request AppError');
  } catch (error) {
    expect(error).toBeInstanceOf(AppError);
    const appError = error as AppError;
    expect(appError.code).toBe('invalid_request');
    expect(appError.statusCode).toBe(400);
    if (messageIncludes !== undefined) {
      expect(appError.message).toContain(messageIncludes);
    }
  }
}

function expectUnsupportedContent(run: () => unknown, blockType: string): void {
  try {
    run();
    expect.fail('expected unsupported_content AppError');
  } catch (error) {
    expect(error).toBeInstanceOf(AppError);
    const appError = error as AppError;
    expect(appError.code).toBe('unsupported_content');
    expect(appError.statusCode).toBe(400);
    expect(appError.message).toContain(blockType);
    // 消息只带块 type，不带块内容（D3）。
    expect(appError.message).not.toContain('base64');
  }
}

describe('toCanonicalMessages（D3 请求映射）', () => {
  it('lifts a string system to the first canonical system message', () => {
    const result = toCanonicalMessages(
      bodyOf({
        system: '你是测试助手',
        messages: [{ role: 'user', content: '问题' }],
      }),
    );
    expect(result.messages).toEqual([
      { role: 'system', content: '你是测试助手' },
      { role: 'user', content: '问题' },
    ]);
    expect(result.toolBlocksDegraded).toBe(0);
    expect(result.thinkingBlocksDropped).toBe(0);
  });

  it('lifts a system block array by joining its text blocks (cache_control ignored)', () => {
    const result = toCanonicalMessages(
      bodyOf({
        system: [
          { type: 'text', text: '第一段', cache_control: { type: 'ephemeral' } },
          { type: 'text', text: '第二段' },
        ],
      }),
    );
    expect(result.messages[0]).toEqual({ role: 'system', content: '第一段\n第二段' });
  });

  it('passes string content through as-is and joins text blocks in order with newlines', () => {
    const result = toCanonicalMessages(
      bodyOf({
        messages: [
          { role: 'user', content: '第一轮提问' },
          { role: 'assistant', content: '第一轮回答' },
          {
            role: 'user',
            content: [
              { type: 'text', text: '块一' },
              { type: 'text', text: '块二' },
            ],
          },
        ],
      }),
    );
    expect(result.messages).toEqual([
      { role: 'user', content: '第一轮提问' },
      { role: 'assistant', content: '第一轮回答' },
      { role: 'user', content: '块一\n块二' },
    ]);
  });

  it('serializes tool_use/tool_result history into the deterministic placeholders (D5 golden)', () => {
    const result = toCanonicalMessages(
      bodyOf({
        messages: [
          { role: 'user', content: '请读配置文件' },
          {
            role: 'assistant',
            content: [
              { type: 'text', text: '我来读取。' },
              { type: 'tool_use', id: 'toolu_01', name: 'read_file', input: { path: '/tmp/demo.txt' } },
            ],
          },
          {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'toolu_01',
                content: '第一行\n第二行',
              },
            ],
          },
        ],
      }),
    );
    // 占位文本逐字钉死（D5 格式：字段顺序固定，JSON 无空白）。
    expect(result.messages[1]).toEqual({
      role: 'assistant',
      content: '我来读取。\n[tool_use id="toolu_01" name="read_file"] {"path":"/tmp/demo.txt"}',
    });
    expect(result.messages[2]).toEqual({
      role: 'user',
      content: '[tool_result id="toolu_01" is_error=false] 第一行\n第二行',
    });
    expect(result.toolBlocksDegraded).toBe(2);
  });

  it('covers placeholder edge fields: missing id/name, non-object input, is_error default and string content', () => {
    const result = toCanonicalMessages(
      bodyOf({
        messages: [
          {
            role: 'assistant',
            content: [
              { type: 'tool_use', input: 'plain' },
              { type: 'tool_use', id: 't2', name: 'n2', input: { k: [1, 2] } },
            ],
          },
          {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 't2', is_error: true, content: [{ type: 'text', text: '失败文本' }] }],
          },
        ],
      }),
    );
    expect(result.messages[0].content).toBe(
      '[tool_use id="" name=""] plain\n[tool_use id="t2" name="n2"] {"k":[1,2]}',
    );
    expect(result.messages[1].content).toBe('[tool_result id="t2" is_error=true] 失败文本');
  });

  it('drops thinking blocks and keeps an emptied message as content:"" with its role', () => {
    const result = toCanonicalMessages(
      bodyOf({
        messages: [
          { role: 'user', content: '问' },
          {
            role: 'assistant',
            content: [
              { type: 'thinking', thinking: '签名思考不转发', signature: 'sig' },
              { type: 'redacted_thinking', data: 'xxx' },
            ],
          },
          { role: 'assistant', content: [{ type: 'text', text: '回答' }, { type: 'thinking', thinking: '思考' }] },
        ],
      }),
    );
    expect(result.messages[1]).toEqual({ role: 'assistant', content: '' });
    expect(result.messages[2]).toEqual({ role: 'assistant', content: '回答' });
    expect(result.thinkingBlocksDropped).toBe(3);
    // 占位以外的块原文不出现在转换产物里（隐私红线：产物只有 role/content/计数）。
    expect(JSON.stringify(result.messages)).not.toContain('签名思考不转发');
    expect(JSON.stringify(result)).not.toContain('sig');
  });

  it('rejects image/document/unknown blocks with unsupported_content and never forwards block payloads', () => {
    expectUnsupportedContent(
      () =>
        toCanonicalMessages(
          bodyOf({ messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', data: 'QUJD' } }] }] }),
        ),
      'image',
    );
    expectUnsupportedContent(
      () => toCanonicalMessages(bodyOf({ messages: [{ role: 'user', content: [{ type: 'document' }] }] })),
      'document',
    );
    expectUnsupportedContent(
      () => toCanonicalMessages(bodyOf({ messages: [{ role: 'user', content: [{ type: 'server_tool_use' }] }] })),
      'server_tool_use',
    );
    // tool_result 内嵌块数组里的 image 同策略拒绝（D5）。
    expectUnsupportedContent(
      () =>
        toCanonicalMessages(
          bodyOf({
            messages: [
              {
                role: 'user',
                content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'image' }] }],
              },
            ],
          }),
        ),
      'image',
    );
  });

  it('rejects non user/assistant roles, empty or non-array messages, and malformed message items', () => {
    expectInvalidRequest(() => toCanonicalMessages(bodyOf({ messages: [] })), 'non-empty');
    expectInvalidRequest(() => toCanonicalMessages(bodyOf({ messages: 'oops' })), 'non-empty');
    expectInvalidRequest(
      () => toCanonicalMessages(bodyOf({ messages: [{ role: 'tool', content: 'x' }] })),
      'role',
    );
    expectInvalidRequest(
      () => toCanonicalMessages(bodyOf({ messages: ['not-an-object'] })),
      'objects',
    );
    expectInvalidRequest(
      () => toCanonicalMessages(bodyOf({ messages: [{ role: 'user', content: 42 }] })),
      'content',
    );
    expectInvalidRequest(() => toCanonicalMessages(bodyOf({ system: 42 })), 'system');
  });

  it('ignores metadata and unknown fields without error (forward compatibility)', () => {
    const body = bodyOf({
      metadata: { user_id: 'user-xyz' },
    }) as AnthropicMessagesBody & Record<string, unknown>;
    body.unknown_future_field = { nested: true };
    const result = toCanonicalMessages(body);
    expect(result.messages).toEqual([{ role: 'user', content: '你好' }]);
    expect(JSON.stringify(result)).not.toContain('user-xyz');
  });
});

describe('guardAnthropicVersion（D4 版本裁决）', () => {
  it('accepts a missing header (null/undefined) as the fallback version', () => {
    expect(() => guardAnthropicVersion(undefined)).not.toThrow();
    expect(() => guardAnthropicVersion(null)).not.toThrow();
    expect(DEFAULT_ANTHROPIC_VERSION).toBe('2023-06-01');
    expect(SUPPORTED_ANTHROPIC_VERSIONS).toEqual(['2023-06-01']);
  });

  it('accepts the supported version', () => {
    expect(() => guardAnthropicVersion('2023-06-01')).not.toThrow();
  });

  it('rejects future or unparseable versions with a 400 listing supported versions', () => {
    for (const bad of ['2099-01-01', 'not-a-date', '', '2023-06-02']) {
      try {
        guardAnthropicVersion(bad);
        expect.fail(`expected version rejection for ${bad}`);
      } catch (error) {
        expect(error).toBeInstanceOf(AppError);
        const appError = error as AppError;
        expect(appError.code).toBe('invalid_request');
        expect(appError.statusCode).toBe(400);
        expect(appError.message).toContain('2023-06-01');
      }
    }
  });
});

describe('guardMaxTokens（D3 必填校验）', () => {
  it('accepts a positive integer', () => {
    expect(guardMaxTokens(bodyOf({ max_tokens: 1024 }))).toBe(1024);
  });

  it('rejects missing, non-number, non-integer and non-positive values', () => {
    for (const bad of [undefined, '1024', 0, -1, 1.5, Number.NaN]) {
      expectInvalidRequest(() => guardMaxTokens(bodyOf({ max_tokens: bad })), 'max_tokens');
    }
  });
});

describe('guardSamplingParams（D3 类型校验，不透传）', () => {
  it('accepts finite numbers, string arrays and an empty stop_sequences', () => {
    expect(() =>
      guardSamplingParams(bodyOf({ temperature: 0.7, top_p: 0.9, stop_sequences: ['。', 'END'] })),
    ).not.toThrow();
    expect(() => guardSamplingParams(bodyOf({ stop_sequences: [] }))).not.toThrow();
    expect(() => guardSamplingParams(bodyOf({}))).not.toThrow();
  });

  it('rejects non-finite temperature/top_p and non-string stop_sequences entries', () => {
    expectInvalidRequest(() => guardSamplingParams(bodyOf({ temperature: 'warm' })), 'temperature');
    expectInvalidRequest(() => guardSamplingParams(bodyOf({ top_p: Number.NaN })), 'top_p');
    expectInvalidRequest(() => guardSamplingParams(bodyOf({ stop_sequences: [1] })), 'stop_sequences');
    expectInvalidRequest(() => guardSamplingParams(bodyOf({ stop_sequences: 'END' })), 'stop_sequences');
  });
});
