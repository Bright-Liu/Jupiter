import { describe, expect, it } from 'vitest';

import {
  normalizeResponsesRequest,
  ResponsesInvalidRequestError,
} from '../../src/protocol/responses-normalize.js';

/**
 * Responses 请求归一单测（add-openai-responses-api tasks.md 1.1-1.6，design D2/D3/D5/D6）：
 * input 多形态、instructions 提升、developer 归一、非文本 part 与语义 item 拒绝、
 * 无状态裁决（任何模式不丢弃）、高级字段严格/丢弃两模式、采样字段校验与 unapplied 清单。
 * 全部表驱动；错误断言 statusCode/code/param 三元组。
 */

function normalize(body: unknown, dropUnsupported = false) {
  return normalizeResponsesRequest(body, { dropUnsupported });
}

/** 断言归一抛出 400 invalid_request 且 param 精确匹配。 */
function expectInvalid(
  body: unknown,
  param: string | null,
  dropUnsupported = false,
): ResponsesInvalidRequestError {
  let thrown: unknown;
  try {
    normalize(body, dropUnsupported);
  } catch (error) {
    thrown = error;
  }
  expect(thrown, `expected 400 invalid_request with param=${param}`).toBeInstanceOf(
    ResponsesInvalidRequestError,
  );
  const appError = thrown as ResponsesInvalidRequestError;
  expect(appError.statusCode).toBe(400);
  expect(appError.code).toBe('invalid_request');
  expect(appError.param).toBe(param);
  return appError;
}

describe('input 归一（design D2）', () => {
  it('normalizes a string input to a single user message', () => {
    const result = normalize({ model: 'agy-gemini-4-carbon', input: '你好' });
    expect(result.messages).toEqual([{ role: 'user', content: '你好' }]);
    expect(result.model).toBe('agy-gemini-4-carbon');
    expect(result.stream).toBe(false);
  });

  it('promotes instructions to the first system message and keeps input order', () => {
    const result = normalize({
      model: 'agy-x',
      instructions: '你是助手',
      input: [
        { role: 'user', content: '第一轮' },
        { role: 'assistant', content: '回答' },
        { role: 'user', content: '第二轮' },
      ],
    });
    expect(result.messages).toEqual([
      { role: 'system', content: '你是助手' },
      { role: 'user', content: '第一轮' },
      { role: 'assistant', content: '回答' },
      { role: 'user', content: '第二轮' },
    ]);
  });

  it('normalizes developer role to system and keeps other roles in order', () => {
    const result = normalize({
      model: 'agy-x',
      input: [
        { role: 'developer', content: '项目规范' },
        { role: 'user', content: '问题' },
      ],
    });
    expect(result.messages).toEqual([
      { role: 'system', content: '项目规范' },
      { role: 'user', content: '问题' },
    ]);
  });

  it('joins input_text/output_text parts with newline and skips blank parts', () => {
    const result = normalize({
      model: 'agy-x',
      input: [
        {
          role: 'user',
          content: [
            { type: 'input_text', text: '第一段' },
            { type: 'input_text', text: '   ' },
            { type: 'output_text', text: '第二段' },
          ],
        },
      ],
    });
    expect(result.messages).toEqual([{ role: 'user', content: '第一段\n第二段' }]);
  });

  it('accepts items with omitted type but role+content (lenient message shape)', () => {
    const result = normalize({ model: 'agy-x', input: [{ role: 'user', content: '无 type 的 item' }] });
    expect(result.messages).toEqual([{ role: 'user', content: '无 type 的 item' }]);
  });

  it('does not mutate the request body', () => {
    const body = {
      model: 'agy-x',
      instructions: '你是助手',
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: '原始' }] }],
    };
    const snapshot = JSON.parse(JSON.stringify(body));
    normalize(body);
    expect(body).toEqual(snapshot);
  });

  it('rejects missing/empty/all-blank input with param "input"', () => {
    expectInvalid({ model: 'agy-x' }, 'input');
    expectInvalid({ model: 'agy-x', input: [] }, 'input');
    expectInvalid({ model: 'agy-x', input: [{ role: 'user', content: '   ' }] }, 'input');
    expectInvalid({ model: 'agy-x', input: 42 }, 'input');
  });

  it('rejects semantic item types naming input[i].type', () => {
    for (const itemType of ['function_call', 'function_call_output', 'reasoning', 'item_reference']) {
      const error = expectInvalid(
        { model: 'agy-x', input: [{ type: itemType, id: 'x' }] },
        'input',
      );
      expect(error.message).toContain(itemType);
    }
  });

  it('rejects unknown roles with param input[i].role', () => {
    expectInvalid({ model: 'agy-x', input: [{ role: 'tool', content: 'x' }] }, 'input[0].role');
  });

  it('rejects non-text parts with param input[i].content[j].type in any mode', () => {
    const body = {
      model: 'agy-x',
      input: [
        {
          role: 'user',
          content: [{ type: 'input_text', text: '看图' }, { type: 'input_image', image_url: 'file.png' }],
        },
      ],
    };
    const error = expectInvalid(body, 'input[0].content[1].type');
    expect(error.message).toContain('input_image');
    // 非文本 part 不可被兼容开关丢弃（design D6：丢弃会改写用户消息语义）。
    expectInvalid(body, 'input[0].content[1].type', true);
  });

  it('rejects malformed content shapes with precise param paths', () => {
    expectInvalid({ model: 'agy-x', input: [{ role: 'user' }] }, 'input[0].content');
    expectInvalid({ model: 'agy-x', input: [{ role: 'user', content: [42] }] }, 'input[0].content[0]');
    expectInvalid(
      { model: 'agy-x', input: [{ role: 'user', content: [{ type: 'input_text', text: 1 }] }] },
      'input',
    );
  });

  it('rejects non-string instructions with param "instructions"', () => {
    expectInvalid({ model: 'agy-x', instructions: 42, input: '你好' }, 'instructions');
  });

  it('ignores blank instructions without error', () => {
    const result = normalize({ model: 'agy-x', instructions: '   ', input: '你好' });
    expect(result.messages).toEqual([{ role: 'user', content: '你好' }]);
  });

  it('rejects non-object bodies', () => {
    expectInvalid(null, null);
    expectInvalid([1, 2], null);
    expectInvalid('str', null);
  });
});

describe('无状态裁决（tasks 1.3，design D5）', () => {
  const input = { model: 'agy-x', input: '你好' };

  it('accepts omitted/null/false store and null/empty previous_response_id', () => {
    expect(normalize(input).messages).toHaveLength(1);
    expect(normalize({ ...input, store: false }).messages).toHaveLength(1);
    expect(normalize({ ...input, store: null }).messages).toHaveLength(1);
    expect(normalize({ ...input, previous_response_id: null }).messages).toHaveLength(1);
    expect(normalize({ ...input, previous_response_id: '   ' }).messages).toHaveLength(1);
  });

  it('rejects store:true with param "store" and stateless-subset message', () => {
    const error = expectInvalid({ ...input, store: true }, 'store');
    expect(error.message).toContain('store:false');
    expect(error.message).toContain('input');
  });

  it('rejects non-empty previous_response_id with param and replay guidance', () => {
    const error = expectInvalid({ ...input, previous_response_id: 'resp_abc' }, 'previous_response_id');
    expect(error.message).toContain('not supported');
  });

  it('rejects store:true even when the compat drop switch is enabled', () => {
    expectInvalid({ ...input, store: true }, 'store', true);
    expectInvalid({ ...input, previous_response_id: 'resp_abc' }, 'previous_response_id', true);
  });
});

describe('高级字段策略（tasks 1.4，design D6）', () => {
  const input = { model: 'agy-x', input: '你好' };

  it('defaults to strict mode: rejects tools naming the first entry type path', () => {
    const error = expectInvalid(
      { ...input, tools: [{ type: 'function', name: 'f' }] },
      'tools[0].type',
    );
    expect(error.message).toContain("'function'");
  });

  it('rejects built-in tool types in strict mode', () => {
    for (const type of ['web_search', 'file_search', 'computer_use', 'code_interpreter']) {
      expectInvalid(
        { ...input, tools: [{ type }] },
        'tools[0].type',
      );
    }
  });

  it('rejects unknown tool types with the type named in the message', () => {
    const error = expectInvalid({ ...input, tools: [{ type: 'mystery_tool' }] }, 'tools[0].type');
    expect(error.message).toContain('mystery_tool');
  });

  it('rejects the other advanced fields with precise params', () => {
    expectInvalid({ ...input, tool_choice: 'auto' }, 'tool_choice');
    expectInvalid({ ...input, reasoning: { effort: 'high' } }, 'reasoning.effort');
    expectInvalid({ ...input, reasoning: { generate_summary: 'auto' } }, 'reasoning');
    expectInvalid({ ...input, text: { format: { type: 'json_schema' } } }, 'text.format');
    expectInvalid({ ...input, include: ['reasoning.encrypted_content'] }, 'include');
    expectInvalid({ ...input, parallel_tool_calls: true }, 'parallel_tool_calls');
  });

  it('treats empty/no-op advanced values as absent', () => {
    expect(normalize({ ...input, tools: [], include: [], reasoning: {}, parallel_tool_calls: false })).toEqual(
      expect.objectContaining({ droppedFields: [] }),
    );
  });

  it('drops the whole advanced field in compat mode and reports sorted names', () => {
    const result = normalize(
      { ...input, tools: [{ type: 'function' }], include: ['x'], parallel_tool_calls: true, reasoning: { effort: 'low' } },
      true,
    );
    expect(result.droppedFields).toEqual(['include', 'parallel_tool_calls', 'reasoning', 'tools']);
    expect(result.messages).toEqual([{ role: 'user', content: '你好' }]);
  });

  it('treats text without format as absent (no-op)', () => {
    const result = normalize({ ...input, text: { other: 1 } }, false);
    expect(result.droppedFields).toEqual([]);
  });
});

describe('采样字段校验与诚实标注（tasks 1.5，design D3）', () => {
  const input = { model: 'agy-x', input: '你好' };

  it('accepts valid sampling params and lists them sorted in unappliedParams', () => {
    const result = normalize({
      ...input,
      seed: 42,
      temperature: 0.7,
      top_p: 0.9,
      max_output_tokens: 256,
      stop: ['END'],
      presence_penalty: 0,
      frequency_penalty: -1,
    });
    expect(result.unappliedParams).toEqual([
      'frequency_penalty',
      'max_output_tokens',
      'presence_penalty',
      'seed',
      'stop',
      'temperature',
      'top_p',
    ]);
  });

  it('rejects invalid sampling values with param = field name', () => {
    expectInvalid({ ...input, temperature: 2.1 }, 'temperature');
    expectInvalid({ ...input, temperature: 'warm' }, 'temperature');
    expectInvalid({ ...input, top_p: 1.5 }, 'top_p');
    expectInvalid({ ...input, max_output_tokens: 0 }, 'max_output_tokens');
    expectInvalid({ ...input, max_output_tokens: 1.5 }, 'max_output_tokens');
    expectInvalid({ ...input, stop: '' }, 'stop');
    expectInvalid({ ...input, stop: ['a', ''] }, 'stop');
    expectInvalid({ ...input, seed: 1.5 }, 'seed');
    expectInvalid({ ...input, presence_penalty: 3 }, 'presence_penalty');
    expectInvalid({ ...input, frequency_penalty: -3 }, 'frequency_penalty');
  });

  it('validates stream as boolean and defaults to false', () => {
    expect(normalize({ ...input, stream: true }).stream).toBe(true);
    expect(normalize(input).stream).toBe(false);
    expectInvalid({ ...input, stream: 'yes' }, 'stream');
  });

  it('collects unknown/extension keys for the debug log (names only)', () => {
    const result = normalize({ ...input, metadata: { a: 1 }, user: 'u1', prompt_cache_key: 'k', mystery: true });
    expect(result.ignoredFields).toEqual(['mystery']);
  });

  it('falls back to empty model string when model is not a string (admission guards first)', () => {
    expect(normalize({ input: '你好' }).model).toBe('');
  });
});
