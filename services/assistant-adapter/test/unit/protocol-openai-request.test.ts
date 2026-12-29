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
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import type { AdapterConfig } from '../../src/config.js';
import { AdapterError } from '../../src/errors.js';
import {
  buildStreamAssistPayload,
  extractDigestInputs,
  parseChatRequest,
  QUERY_TEXT_TRUNCATION_MARKER,
  truncateSegments,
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

/**
 * 通道一图像候选字段离线夹具（add-multimodal-image-input tasks 0.2）。
 *
 * 0.1 证据（tasks.md 0.1 注记、design.md D8）：
 * - v1alpha 有 sessions:addContextFile→fileIds 图像路径
 *   （pocs/01-workbuddy-streamassist/scripts/streamassist_proxy.py:288,394，
 *   上传体 {fileName, mimeType, fileContents}，assist 体附 fileIds）；
 * - fork 6ba5085 实证 v1 schema 无 fileIds 且拒绝；现行 adapter 只发 query.text。
 * - 顶层 input/contents 候选被归档 assistant-adapter spec 明确排除
 *   （不得依赖 v1alpha 专属跳过字段、不包含 input），不为其构造快照。
 * 夹具图全部为合成 1x1 PNG（透明底标准测试图），prompt 为 D8 规定的中性文案，
 * 无员工图片、无签名 URL；全程零网络请求。
 * 探针结论为 (c) 证据不足：本组同时钉住降级语义——OpenAI 侧图像分片一律
 * 400 image_input_unsupported（tasks 3.2），payload 绝不携带任何图像候选字段。
 */
describe('通道一图像候选字段离线夹具（tasks 0.2）', () => {
  /** 合成 1x1 PNG：夹具与 OpenAI 侧试验共用同一向量，70 字节、PNG 魔数 89504e47。 */
  const SYN_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const SYN_PNG_URI = `data:image/png;base64,${SYN_PNG_B64}`;

  /** 夹具读取：与 sse-parse.test.ts 同一 import.meta.url 相对路径风格。 */
  function readFixture(name: string): string {
    return readFileSync(new URL(`../fixtures/${name}`, import.meta.url), 'utf8');
  }

  /** 断言 base64 解码后是 PNG 魔数，保证夹具图真实可解码。 */
  function expectPngMagic(base64: string): void {
    const decoded = Buffer.from(base64, 'base64');
    expect(decoded.subarray(0, 4).toString('hex')).toBe('89504e47');
  }

  it('query.image：候选字段为 query 下单字符串 base64，且为可解码 PNG', () => {
    const payload = JSON.parse(readFixture('streamassist-image-query-image.json')) as {
      query: { text: string; image: string };
    };

    expect(payload.query.text).toBe('describe this image in one word');
    expect(typeof payload.query.image).toBe('string');
    expectPngMagic(payload.query.image);
  });

  it('query.images：候选字段为 query 下 base64 数组（多图）', () => {
    const payload = JSON.parse(readFixture('streamassist-image-query-images.json')) as {
      query: { images: string[] };
    };

    expect(Array.isArray(payload.query.images)).toBe(true);
    expect(payload.query.images).toHaveLength(2);
    for (const image of payload.query.images) {
      expectPngMagic(image);
    }
  });

  it('query.inlineData：候选字段为 {mimeType, data} 对象', () => {
    const payload = JSON.parse(readFixture('streamassist-image-query-inline-data.json')) as {
      query: { inlineData: { mimeType: string; data: string } };
    };

    expect(payload.query.inlineData.mimeType).toBe('image/png');
    expectPngMagic(payload.query.inlineData.data);
  });

  it('query.parts[].inlineData：候选字段为 parts 数组内 text/inlineData 交错', () => {
    const payload = JSON.parse(readFixture('streamassist-image-query-parts-inlinedata.json')) as {
      query: { parts: Array<{ text?: string; inlineData?: { mimeType: string; data: string } }> };
    };

    expect(payload.query.parts).toHaveLength(2);
    expect(payload.query.parts[0]?.text).toBe('describe this image in one word');
    expect(payload.query.parts[1]?.inlineData?.mimeType).toBe('image/png');
    expectPngMagic(payload.query.parts[1]?.inlineData?.data ?? '');
  });

  it('v1alpha fileIds：POC 实证形态为顶层 session+fileIds 引用（非内联）', () => {
    const payload = JSON.parse(readFixture('streamassist-image-v1alpha-fileids.json')) as {
      session: string;
      fileIds: string[];
      query: { text: string };
    };

    expect(payload.session).toContain('/sessions/');
    expect(Array.isArray(payload.fileIds)).toBe(true);
    expect(payload.fileIds[0]).toMatch(/^context-file-/);
    expect(payload.query.text).toBe('describe this image in one word');
  });

  it('GCS fileUri：候选为 inlineData.fileUri 引用形态（gs:// URI）', () => {
    const payload = JSON.parse(readFixture('streamassist-image-gcs-fileuri.json')) as {
      query: { inlineData: { mimeType: string; fileUri: string } };
    };

    expect(payload.query.inlineData.mimeType).toBe('image/png');
    expect(payload.query.inlineData.fileUri).toMatch(/^gs:\/\//);
  });

  it('降级试验：四种 OpenAI 图像分片形态（对象/字符串 url/input_image/驼峰字段）均 400 image_input_unsupported，且错误体不含 base64', () => {
    const bodies: unknown[] = [
      { model: 'ge-streamassist', messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: SYN_PNG_URI } }] }] },
      { model: 'ge-streamassist', messages: [{ role: 'user', content: [{ type: 'image_url', image_url: SYN_PNG_URI }] }] },
      { model: 'ge-streamassist', messages: [{ role: 'user', content: [{ type: 'input_image', image_url: SYN_PNG_URI }] }] },
      { model: 'ge-streamassist', messages: [{ role: 'user', content: [{ type: 'image_url', imageUrl: SYN_PNG_URI }] }] },
    ];
    for (const [index, body] of bodies.entries()) {
      const err = parseInvalid(body, testConfig());
      expect(err.outboundCode, `形态 ${index}`).toBe('image_input_unsupported');
      expect(err.message, `形态 ${index}`).toContain('image');
      expect(err.message, `形态 ${index}`).not.toContain(SYN_PNG_B64);
      expect(err.message, `形态 ${index}`).not.toContain('data:image');
    }
  });

  it('降级试验：text-only 请求的 streamAssist payload 精确等于 {query:{text}}，不携带任何图像候选字段', () => {
    const req = parseOk(
      {
        model: 'ge-streamassist',
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'describe this image in one word' }] },
        ],
      },
      testConfig(),
    );
    const payload = buildStreamAssistPayload(req, testConfig());

    expect(payload).toEqual({ query: { text: 'describe this image in one word' } });
    // 键集合断言（子串断言会误伤 prompt 正文里的 "image" 一词）：
    // 顶层只有 query，query 下只有 text，无任何图像候选字段。
    expect(Object.keys(payload)).toEqual(['query']);
    expect(Object.keys(payload.query)).toEqual(['text']);
  });
});

describe('parseChatRequest queryText 段级截断（add-query-text-truncation）', () => {
  const MARKER = QUERY_TEXT_TRUNCATION_MARKER;

  /** 多轮超限夹具：system + 两条 5KB 历史 + 最新问题。 */
  function longConversationBody() {
    return {
      model: 'ge-streamassist',
      messages: [
        { role: 'system', content: '你是测试助手' },
        { role: 'user', content: 'A'.repeat(5000) },
        { role: 'assistant', content: 'B'.repeat(5000) },
        { role: 'user', content: '最新问题' },
      ],
    };
  }

  it('config 未设置 queryTextMaxBytes：不截断，历史全量拼接（手工配置口径=关闭）', () => {
    const req = parseOk(longConversationBody(), testConfig());
    expect(req.queryText).toContain('A'.repeat(100));
    expect(req.queryText).toContain('B'.repeat(100));
    expect(req.queryText).not.toContain(MARKER);
  });

  it('config.queryTextMaxBytes=0：显式关闭，不截断', () => {
    const config = { ...testConfig(), queryTextMaxBytes: 0 };
    const req = parseOk(longConversationBody(), config);
    expect(req.queryText).toContain('A'.repeat(100));
    expect(req.queryText).not.toContain(MARKER);
  });

  it('多轮超限：保留首段 system 与最新消息，中间段被丢弃并插入标记，总字节不超上限', () => {
    const config = { ...testConfig(), queryTextMaxBytes: 4096 };
    const req = parseOk(longConversationBody(), config);

    expect(req.queryText).toContain('[SYSTEM]: 你是测试助手');
    expect(req.queryText).toContain('[USER]: 最新问题');
    expect(req.queryText).toContain(MARKER);
    // 中间历史被截掉。
    expect(req.queryText).not.toContain('AAAA');
    expect(req.queryText).not.toContain('BBBB');
    // 预算口径：UTF-8 总字节 ≤ 上限。
    expect(Buffer.byteLength(req.queryText, 'utf8')).toBeLessThanOrEqual(4096);
    // 标记只出现一次，且位于 system 段之后。
    expect(req.queryText.split(MARKER)).toHaveLength(2);
    expect(req.queryText.indexOf(MARKER)).toBeGreaterThan(req.queryText.indexOf('[SYSTEM]'));
  });

  it('未超限时不插标记：恰好等于上限的请求原样通过', () => {
    const text = '好'.repeat(100); // 300 字节；单条消息不加角色前缀（POC 规则）
    const config = { ...testConfig(), queryTextMaxBytes: Buffer.byteLength(text, 'utf8') };
    const req = parseOk({ model: 'ge-streamassist', messages: [{ role: 'user', content: text }] }, config);
    expect(req.queryText).toBe(text);
    expect(req.queryText).not.toContain(MARKER);
  });

  it('单条超长消息：硬切到预算内，无乱码（UTF-8 边界安全），总字节不超上限', () => {
    const config = { ...testConfig(), queryTextMaxBytes: 1024 };
    const req = parseOk(
      { model: 'ge-streamassist', messages: [{ role: 'user', content: '好'.repeat(3000) }] },
      config,
    );

    expect(req.queryText).toContain(MARKER);
    expect(Buffer.byteLength(req.queryText, 'utf8')).toBeLessThanOrEqual(1024);
    // 切点落在字符边界：不含替换符，且开头是完整的「好」序列。
    expect(req.queryText).not.toContain('\uFFFD');
    expect(req.queryText).toContain('好'.repeat(50));
  });

  it('截断不改变会话键摘要输入：systemPrompt 与 firstUserMessage 仍是消息原文', () => {
    const config = { ...testConfig(), queryTextMaxBytes: 4096 };
    const body = longConversationBody();
    const req = parseOk(body, config);
    const digest = extractDigestInputs(req);

    expect(digest.systemPrompt).toBe('你是测试助手');
    expect(digest.firstUserMessage).toBe('A'.repeat(5000));
  });

  it('truncateSegments 纯函数：首段巨大放不下时弃头保尾', () => {
    const hugeFirst = 'S'.repeat(4000);
    const result = truncateSegments([hugeFirst, 'tail-1', 'tail-2'], 1024);

    expect(result[0]).toBe(MARKER); // 无头段，标记打头
    expect(result).toContain('tail-1');
    expect(result).toContain('tail-2');
    expect(Buffer.byteLength(result.join('\n\n'), 'utf8')).toBeLessThanOrEqual(1024);
  });

  it('truncateSegments 纯函数：未超限原样返回（不复制改写内容）', () => {
    const segments = ['[SYSTEM]: s', '[USER]: u'];
    expect(truncateSegments(segments, 4096)).toEqual(segments);
  });
});
