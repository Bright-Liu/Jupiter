/**
 * OpenAI 请求校验与 streamAssist v1 请求构造单元测试（Task 3 Step 1）。
 *
 * 断言口径来自 task-3-brief.md 与裁决：
 * - 解析失败一律抛 AdapterError(kind='invalid_request')，message 点名具体问题；
 * - queryText 拼接照 POC resolve_session_and_delta：多于一条消息时按
 *   `[ROLE]: text` 段空行连接（system 段角色标 [SYSTEM] 前置），单条直接用文本；
 * - buildStreamAssistPayload 键集合精确断言：只含 query.text 与按需
 *   generationSpec.modelId，多余键即测试失败。
 */
import { describe, expect, it } from 'vitest';

import type { AdapterConfig } from '../../src/config.js';
import { AdapterError } from '../../src/errors.js';
import {
  buildStreamAssistPayload,
  extractDigestInputs,
  parseChatRequest,
  type ChatRequest,
} from '../../src/protocol/openai-request.js';

/** 测试用配置：modelMap 覆盖空值与非空值两类模型。 */
function testConfig(): AdapterConfig {
  return {
    port: 0,
    projectId: 'proj',
    location: 'global',
    appId: 'app',
    assistantId: 'default_assistant',
    upstreamTimeoutMs: 300000,
    maxRetries: 1,
    modelMap: { 'ge-streamassist': '', neon: 'gemini-neon' },
    bearerToken: null,
  };
}

/** 解析成功的辅助：失败时让 vitest 直接抛出原始错误。 */
function parseOk(body: unknown, config: AdapterConfig): ChatRequest {
  return parseChatRequest(body, config);
}

/** 断言抛出 invalid_request 并回传错误对象。 */
function parseInvalid(body: unknown, config: AdapterConfig, kind: AdapterError['kind'] = 'invalid_request'): AdapterError {
  try {
    parseChatRequest(body, config);
  } catch (err) {
    expect(err).toBeInstanceOf(AdapterError);
    const adapterErr = err as AdapterError;
    expect(adapterErr.kind).toBe(kind);
    return adapterErr;
  }
  throw new Error('预期 parseChatRequest 抛出 AdapterError，但未抛出');
}

describe('parseChatRequest 基本解析', () => {
  it('普通单条 user 文本：queryText 直接用文本，不加角色前缀', () => {
    const req = parseOk(
      { model: 'ge-streamassist', messages: [{ role: 'user', content: '你好' }] },
      testConfig(),
    );

    expect(req.model).toBe('ge-streamassist');
    expect(req.queryText).toBe('你好');
    expect(req.systemPrompt).toBeNull();
    expect(req.firstUserMessage).toBe('你好');
    expect(req.explicitSessionId).toBeNull();
    expect(req.stream).toBe(false);
  });

  it('system+user 多消息：queryText 为 [SYSTEM] 前置、[USER] 段空行连接', () => {
    const req = parseOk(
      {
        model: 'ge-streamassist',
        messages: [
          { role: 'system', content: '你是助手' },
          { role: 'user', content: '天气如何' },
        ],
      },
      testConfig(),
    );

    expect(req.queryText).toBe('[SYSTEM]: 你是助手\n\n[USER]: 天气如何');
    expect(req.systemPrompt).toBe('你是助手');
    expect(req.firstUserMessage).toBe('天气如何');
  });

  it('多消息含 assistant 轮次：按出现顺序拼段', () => {
    const req = parseOk(
      {
        model: 'ge-streamassist',
        messages: [
          { role: 'system', content: 'sys' },
          { role: 'user', content: 'q1' },
          { role: 'assistant', content: 'a1' },
          { role: 'user', content: 'q2' },
        ],
      },
      testConfig(),
    );

    expect(req.queryText).toBe('[SYSTEM]: sys\n\n[USER]: q1\n\n[ASSISTANT]: a1\n\n[USER]: q2');
    expect(req.firstUserMessage).toBe('q1');
  });

  it('单条消息时直接用文本：即使 role 是 system 也不加前缀', () => {
    const req = parseOk(
      { model: 'ge-streamassist', messages: [{ role: 'system', content: '只有一条' }] },
      testConfig(),
    );

    expect(req.queryText).toBe('只有一条');
  });

  it('content 为 parts 数组时取 text 段拼接，非 text 之外的未知顶层字段宽容', () => {
    const req = parseOk(
      {
        model: 'ge-streamassist',
        temperature: 0.5,
        top_p: 1,
        metadata: { foo: 'bar' },
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: '第一段' },
              { type: 'text', text: '第二段' },
            ],
          },
        ],
      },
      testConfig(),
    );

    expect(req.queryText).toBe('第一段\n第二段');
    expect(req.firstUserMessage).toBe('第一段\n第二段');
  });

  it('parts 数组里的空 text 段被过滤，全空段得到空文本', () => {
    const req = parseOk(
      {
        model: 'ge-streamassist',
        messages: [
          { role: 'user', content: [{ type: 'text', text: '' }, { type: 'text', text: '有字' }] },
        ],
      },
      testConfig(),
    );

    expect(req.queryText).toBe('有字');
  });

  it('stream 缺省 false；传 true 生效', () => {
    const defaulted = parseOk(
      { model: 'ge-streamassist', messages: [{ role: 'user', content: 'q' }] },
      testConfig(),
    );

    expect(defaulted.stream).toBe(false);

    const streaming = parseOk(
      { model: 'ge-streamassist', messages: [{ role: 'user', content: 'q' }], stream: true },
      testConfig(),
    );

    expect(streaming.stream).toBe(true);
  });
});

describe('parseChatRequest systemPrompt 提取', () => {
  it('systemPrompt 取首条 system 文本', () => {
    const req = parseOk(
      {
        model: 'ge-streamassist',
        messages: [
          { role: 'system', content: '第一条系统提示' },
          { role: 'system', content: '第二条系统提示' },
          { role: 'user', content: 'q' },
        ],
      },
      testConfig(),
    );

    expect(req.systemPrompt).toBe('第一条系统提示');
  });

  it('空 system（空串/纯空白）视为 null', () => {
    const empty = parseOk(
      {
        model: 'ge-streamassist',
        messages: [
          { role: 'system', content: '   \n\t ' },
          { role: 'user', content: 'q' },
        ],
      },
      testConfig(),
    );

    expect(empty.systemPrompt).toBeNull();
  });

  it('无 system 消息时 systemPrompt 为 null', () => {
    const req = parseOk(
      {
        model: 'ge-streamassist',
        messages: [
          { role: 'user', content: 'q1' },
          { role: 'assistant', content: 'a1' },
        ],
      },
      testConfig(),
    );

    expect(req.systemPrompt).toBeNull();
    expect(req.firstUserMessage).toBe('q1');
  });
});

describe('parseChatRequest firstUserMessage', () => {
  it('取第一条 role=user 消息的文本，后续 user 消息不影响', () => {
    const req = parseOk(
      {
        model: 'ge-streamassist',
        messages: [
          { role: 'assistant', content: 'hi' },
          { role: 'user', content: '首个问题' },
          { role: 'user', content: '第二个问题' },
        ],
      },
      testConfig(),
    );

    expect(req.firstUserMessage).toBe('首个问题');
  });

  it('没有任何 user 消息时 firstUserMessage 为空串', () => {
    const req = parseOk(
      { model: 'ge-streamassist', messages: [{ role: 'system', content: 'sys' }] },
      testConfig(),
    );

    expect(req.firstUserMessage).toBe('');
  });
});

describe('parseChatRequest 显式会话 user 字段', () => {
  it('user 合法（KEY_COMPONENT_PATTERN）时 explicitSessionId=user', () => {
    const req = parseOk(
      { model: 'ge-streamassist', messages: [{ role: 'user', content: 'q' }], user: 'caller-1.session_2' },
      testConfig(),
    );

    expect(req.explicitSessionId).toBe('caller-1.session_2');
  });

  it('user 含冒号时拒绝，message 说明 user 字段非法', () => {
    const err = parseInvalid(
      { model: 'ge-streamassist', messages: [{ role: 'user', content: 'q' }], user: 'ns:id-1' },
      testConfig(),
    );

    expect(err.message).toContain('user');
  });

  it('user 空串时拒绝（不满足 KEY_COMPONENT_PATTERN 的 1-64 长度）', () => {
    const err = parseInvalid(
      { model: 'ge-streamassist', messages: [{ role: 'user', content: 'q' }], user: '' },
      testConfig(),
    );

    expect(err.message).toContain('user');
  });

  it('user 超 64 字符时拒绝', () => {
    const err = parseInvalid(
      {
        model: 'ge-streamassist',
        messages: [{ role: 'user', content: 'q' }],
        user: 'a'.repeat(65),
      },
      testConfig(),
    );

    expect(err.message).toContain('user');
  });

  it('user 为 null 时视为未提供，explicitSessionId=null', () => {
    const req = parseOk(
      { model: 'ge-streamassist', messages: [{ role: 'user', content: 'q' }], user: null },
      testConfig(),
    );

    expect(req.explicitSessionId).toBeNull();
  });
});

describe('parseChatRequest 拒绝清单', () => {
  it('body 不是对象时抛 invalid_request', () => {
    for (const body of [null, 'text', 42, []]) {
      const err = parseInvalid(body, testConfig());
      expect(err.message.length).toBeGreaterThan(0);
    }
  });

  it('model 缺失时抛 invalid_request 且 message 提到 model', () => {
    const err = parseInvalid({ messages: [{ role: 'user', content: 'q' }] }, testConfig());

    expect(err.message).toContain('model');
  });

  it('messages 缺失或空数组时抛 invalid_request', () => {
    const missing = parseInvalid({ model: 'ge-streamassist' }, testConfig());
    expect(missing.message).toContain('messages');

    const empty = parseInvalid({ model: 'ge-streamassist', messages: [] }, testConfig());
    expect(empty.message).toContain('messages');
  });

  it('model 不在 modelMap 时抛受控 model_not_allowed（403 不可重试，tasks 4.2）', () => {
    let err: AdapterError | undefined;
    try {
      parseChatRequest({ model: 'gpt-4o', messages: [{ role: 'user', content: 'q' }] }, testConfig());
    } catch (caught) {
      err = caught as AdapterError;
    }

    expect(err).toBeInstanceOf(AdapterError);
    expect(err?.kind).toBe('model_not_allowed');
    expect(err?.message).toContain('model_not_allowed');
    // 受控错误面：403、不可重试，errorClass 即契约码（台账/指标消费同值）。
    expect(err?.httpStatus).toBe(403);
    expect(err?.retryable).toBe(false);
    expect(err?.errorClass).toBe('model_not_allowed');
  });

  it('tools / tool_choice / functions / response_format 任一出现即抛并点名参数', () => {
    const base = { model: 'ge-streamassist', messages: [{ role: 'user', content: 'q' }] };
    const cases: Record<string, unknown>[] = [
      { ...base, tools: [] },
      { ...base, tool_choice: 'auto' },
      { ...base, functions: [] },
      { ...base, response_format: { type: 'json_object' } },
    ];

    for (const body of cases) {
      const err = parseInvalid(body, testConfig());
      const named = ['tools', 'tool_choice', 'functions', 'response_format'].find((name) =>
        err.message.includes(name),
      );
      expect(named, `message 应点名不支持参数，实际 message: ${err.message}`).toBeDefined();
    }
  });

  it('丢弃模式关闭时（夹具未设 dropUnsupportedParams）同样拒绝：缺省行为是严格', () => {
    parseInvalid(
      { model: 'ge-streamassist', messages: [{ role: 'user', content: 'q' }], tools: [] },
      testConfig(),
    );
  });

  it('messages 内 image_url part 显式拒绝：400 image_input_unsupported 且不含 URL 原文（tasks 3.2）', () => {
    const err = parseInvalid(
      {
        model: 'ge-streamassist',
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: '看图' },
              { type: 'image_url', image_url: { url: 'https://example.com/a.png' } },
            ],
          },
        ],
      },
      testConfig(),
    );

    // 新语义（add-multimodal-image-input tasks 3.2）：对外码=契约码 image_input_unsupported，
    // message 含固定 reason 与分片序号，不含 URL/base64 原文。
    expect(err.outboundCode).toBe('image_input_unsupported');
    expect(err.httpStatus).toBe(400);
    expect(err.message).toContain('image');
    expect(err.message).not.toContain('https://example.com');
  });

  it('非布尔 stream 抛 invalid_request', () => {
    parseInvalid(
      { model: 'ge-streamassist', messages: [{ role: 'user', content: 'q' }], stream: 'true' },
      testConfig(),
    );
  });

  it('消息缺 role 或 content 非字符串/分片数组时抛 invalid_request', () => {
    const noRole = parseInvalid(
      { model: 'ge-streamassist', messages: [{ content: 'q' }] },
      testConfig(),
    );
    expect(noRole.message).toContain('role');

    parseInvalid(
      { model: 'ge-streamassist', messages: [{ role: 'user', content: 123 }] },
      testConfig(),
    );
  });
});

describe('queryText POC 行为细节', () => {
  it('消息数大于 1 时空文本消息被跳过，其余仍加角色前缀', () => {
    const req = parseOk(
      {
        model: 'ge-streamassist',
        messages: [
          { role: 'user', content: '' },
          { role: 'user', content: '真实问题' },
        ],
      },
      testConfig(),
    );

    expect(req.queryText).toBe('[USER]: 真实问题');
  });

  it('全部消息文本真正为空时回退 POC 固定文本「继续」', () => {
    const req = parseOk(
      {
        model: 'ge-streamassist',
        messages: [
          { role: 'user', content: '' },
          { role: 'assistant', content: '' },
        ],
      },
      testConfig(),
    );

    expect(req.queryText).toBe('继续');
  });

  it('POC 字面行为：纯空白文本在多消息时留下角色前缀，不触发回退', () => {
    // POC 的 strip() 作用于拼接结果：'[ASSISTANT]:   ' trim 后仍剩前缀。
    const req = parseOk(
      {
        model: 'ge-streamassist',
        messages: [
          { role: 'user', content: '' },
          { role: 'assistant', content: '  ' },
        ],
      },
      testConfig(),
    );

    expect(req.queryText).toBe('[ASSISTANT]:');
  });

  it('多消息里首条 user 的文本来自 parts 拼接', () => {
    const req = parseOk(
      {
        model: 'ge-streamassist',
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'part-1' }, { type: 'text', text: 'part-2' }] },
          { role: 'user', content: 'later' },
        ],
      },
      testConfig(),
    );

    expect(req.firstUserMessage).toBe('part-1\npart-2');
    expect(req.queryText).toBe('[USER]: part-1\npart-2\n\n[USER]: later');
  });
});

describe('buildStreamAssistPayload', () => {
  it('键集合精确：空映射值时只有 query（内含 text），无多余键', () => {
    const req = parseOk(
      { model: 'ge-streamassist', messages: [{ role: 'user', content: 'q' }] },
      testConfig(),
    );
    const payload = buildStreamAssistPayload(req, testConfig());

    // 键集合精确断言：多余键即测试失败。
    expect(Object.keys(payload).sort()).toEqual(['query']);
    expect(Object.keys(payload.query).sort()).toEqual(['text']);
    expect(payload.query.text).toBe('q');
    expect(payload.generationSpec).toBeUndefined();
  });

  it('modelMap 值非空时才发 generationSpec.modelId，键集合精确', () => {
    const config = testConfig();
    const req = parseOk({ model: 'neon', messages: [{ role: 'user', content: 'q' }] }, config);
    const payload = buildStreamAssistPayload(req, config);

    expect(Object.keys(payload).sort()).toEqual(['generationSpec', 'query']);
    expect(Object.keys(payload.generationSpec ?? {}).sort()).toEqual(['modelId']);
    expect(payload.generationSpec?.modelId).toBe('gemini-neon');
    expect(Object.keys(payload.query).sort()).toEqual(['text']);
  });

  it('payload 不含 assistSkippingMode、input、session、fileIds', () => {
    const config = testConfig();
    const req = parseOk(
      { model: 'neon', messages: [{ role: 'user', content: 'q' }] },
      config,
    );
    const payload = buildStreamAssistPayload(req, config);

    for (const banned of ['assistSkippingMode', 'input', 'session', 'fileIds']) {
      expect(banned in payload).toBe(false);
    }
  });
});

describe('extractDigestInputs', () => {
  it('返回 systemPrompt 与 firstUserMessage，供 Task 6 会话键计算', () => {
    const config = testConfig();
    const req = parseOk(
      {
        model: 'ge-streamassist',
        messages: [
          { role: 'system', content: 'sys prompt' },
          { role: 'user', content: 'first question' },
        ],
      },
      config,
    );

    const inputs = extractDigestInputs(req);
    expect(inputs.systemPrompt).toBe('sys prompt');
    expect(inputs.firstUserMessage).toBe('first question');
  });

  it('无 system 时 systemPrompt 为 null，返回对象只含两个键', () => {
    const config = testConfig();
    const req = parseOk(
      { model: 'ge-streamassist', messages: [{ role: 'user', content: 'q' }] },
      config,
    );

    const inputs = extractDigestInputs(req);
    expect(Object.keys(inputs).sort()).toEqual(['firstUserMessage', 'systemPrompt']);
    expect(inputs.systemPrompt).toBeNull();
  });
});

describe('model_not_allowed 回显截断（阶段一加固 e 项）', () => {
  it('超长 model 截到 64 字符加省略号，消息仍含 model_not_allowed: 前缀', () => {
    const err = parseInvalid(
      { model: 'm'.repeat(100), messages: [{ role: 'user', content: 'q' }] },
      testConfig(),
      'model_not_allowed',
    );

    expect(err.message).toContain('model_not_allowed: ');
    expect(err.message).toContain(`${'m'.repeat(64)}…`);
    expect(err.message).not.toContain('m'.repeat(65));
  });

  it('恰好 64 字符的 model 原样回显，不加省略号', () => {
    const err = parseInvalid(
      { model: 'n'.repeat(64), messages: [{ role: 'user', content: 'q' }] },
      testConfig(),
      'model_not_allowed',
    );

    expect(err.message).toBe(`model_not_allowed: ${'n'.repeat(64)}`);
  });
});

describe('parseChatRequest 丢弃模式（dropUnsupportedParams）', () => {
  /** 打开丢弃模式的配置：其余字段与基础夹具一致。 */
  function lenientConfig(): AdapterConfig {
    return { ...testConfig(), dropUnsupportedParams: true };
  }

  /** agent 客户端（如 dsh）的典型请求：带工具定义，也带 adapter 不读取的输出上限等字段。 */
  const agentRequest = {
    model: 'ge-streamassist',
    messages: [{ role: 'user', content: '你好' }],
    tools: [
      { type: 'function', function: { name: 'read_file', parameters: { type: 'object', properties: {} } } },
    ],
    tool_choice: 'auto',
    response_format: { type: 'json_object' },
    max_completion_tokens: 1024,
    stream_options: { include_usage: true },
  };

  it('不支持的参数出现时不抛，droppedParams 按清单顺序列出，queryText 不受影响', () => {
    const req = parseOk(agentRequest, lenientConfig());

    expect(req.queryText).toBe('你好');
    expect(req.droppedParams).toEqual(['tools', 'tool_choice', 'response_format']);
  });

  it('没有不支持参数时 droppedParams 为空数组', () => {
    const req = parseOk(
      { model: 'ge-streamassist', messages: [{ role: 'user', content: '你好' }] },
      lenientConfig(),
    );

    expect(req.droppedParams).toEqual([]);
  });

  it('缺省（开关关闭）仍是严格拒绝：同一请求点名 tools', () => {
    const err = parseInvalid(agentRequest, testConfig());

    expect(err.message).toBe('unsupported parameter: tools');
  });

  it('丢弃模式不放宽其他校验：多模态分片、非法 user、非法 model 照旧拒绝', () => {
    const imageErr = parseInvalid(
      {
        model: 'ge-streamassist',
        messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://x/y.png' } }] }],
      },
      lenientConfig(),
    );
    // tasks 3.2 新语义：丢弃模式也不放宽图像拒绝——400 image_input_unsupported。
    expect(imageErr.outboundCode).toBe('image_input_unsupported');
    expect(imageErr.message).toContain('image');
    expect(imageErr.message).not.toContain('https://x/y.png');

    const userErr = parseInvalid(
      { model: 'ge-streamassist', messages: [{ role: 'user', content: 'q' }], user: 'a:b' },
      lenientConfig(),
    );
    expect(userErr.message).toContain('user');

    const modelErr = parseInvalid(
      { model: 'gpt-4o', messages: [{ role: 'user', content: 'q' }], tools: [] },
      lenientConfig(),
      'model_not_allowed',
    );
    expect(modelErr.message).toContain('model_not_allowed');
  });
});
