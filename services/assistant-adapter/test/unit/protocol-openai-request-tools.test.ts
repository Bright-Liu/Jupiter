/**
 * OpenAI 请求侧工具调用模拟单元测试（add-adapter-tool-simulation）。
 *
 * 断言口径来自 change design D2/D5/D6：
 * - 模拟生效（enabled 且 caller 命中灰度名单）时，tools/tool_choice 由模拟器消费，
 *   不再按不支持参数拒绝或丢弃；协议段以固定首尾标记追加在 queryText 末尾，
 *   不写入 systemPrompt（会话摘要输入不变）；
 * - tool_choice:"none" 等同无工具路径：不注入协议段、不计入丢弃；
 * - 模拟关闭或请求不带 tools 时，queryText 与关闭态逐字节一致（零差异）；
 * - 工具声明校验与历史回环校验失败一律 400（invalid_request），toolReason
 *   供 tool_simulation 结构化事件使用（design D7）。
 */
import { describe, expect, it } from 'vitest';

import type { AdapterConfig } from '../../src/config.js';
import { AdapterError } from '../../src/errors.js';
import { parseChatRequest, type ChatRequest } from '../../src/protocol/openai-request.js';

/** 测试用基础配置：与 protocol-openai-request.test.ts 夹具一致，不带 toolSimulation 字段。 */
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

/** 工具模拟全量灰度配置：'*' 名单，上限取 design D10 缺省值。 */
function simEnabledAll(): AdapterConfig {
  return {
    ...testConfig(),
    toolSimulation: { enabled: true, callers: ['*'], maxTools: 64, maxSchemaBytes: 32768, nameLogAllowlist: [] },
  };
}

/** 工具模拟精确名单灰度配置：仅 callers 里列出的 caller 命中。 */
function simEnabledCaller(callerId: string): AdapterConfig {
  return {
    ...testConfig(),
    toolSimulation: { enabled: true, callers: [callerId], maxTools: 64, maxSchemaBytes: 32768, nameLogAllowlist: [] },
  };
}

/** 命中精确名单的测试 caller_id（准入链鉴权产出）。 */
const CALLER_ID = 'dsh-agent';

/** 解析成功的辅助：callerId 透传为 options 第三参，未传时不带 options。 */
function parseOk(body: unknown, config: AdapterConfig, callerId?: string): ChatRequest {
  return parseChatRequest(body, config, callerId === undefined ? undefined : { callerId });
}

/** 断言抛出 invalid_request 并回传错误对象。 */
function parseInvalid(body: unknown, config: AdapterConfig, callerId?: string): AdapterError {
  try {
    parseChatRequest(body, config, callerId === undefined ? undefined : { callerId });
  } catch (err) {
    expect(err).toBeInstanceOf(AdapterError);
    const adapterErr = err as AdapterError;
    expect(adapterErr.kind).toBe('invalid_request');
    return adapterErr;
  }
  throw new Error('预期 parseChatRequest 抛出 AdapterError，但未抛出');
}

/** 合法工具声明：get_weather，带 description 与 parameters。 */
const weatherTool = {
  type: 'function',
  function: {
    name: 'get_weather',
    description: '查询城市天气',
    parameters: {
      type: 'object',
      properties: { city: { type: 'string' } },
      required: ['city'],
    },
  },
};

/** 带工具声明的最小请求体：extra 合并 tool_choice 等额外顶层字段。 */
function toolsBody(tools: unknown, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    model: 'ge-streamassist',
    messages: [{ role: 'user', content: '北京天气怎么样' }],
    tools,
    ...extra,
  };
}

describe('parseChatRequest 工具模拟生效（tools 由模拟器消费）', () => {
  it('合法 tools + tool_choice auto：不再按不支持参数拒绝，toolMode 为 simulated', () => {
    const req = parseOk(toolsBody([weatherTool], { tool_choice: 'auto' }), simEnabledAll(), CALLER_ID);

    expect(req.toolMode).toBe('simulated');
    expect(req.droppedParams).toEqual([]);
  });

  it('toolContext 非 null 且 tools 已规范化：缺省 parameters 补成 {type:"object"}', () => {
    const nameOnlyTool = { type: 'function', function: { name: 'ping', description: '探活' } };
    const req = parseOk(
      toolsBody([weatherTool, nameOnlyTool], { tool_choice: 'auto' }),
      simEnabledAll(),
      CALLER_ID,
    );

    expect(req.toolContext).not.toBeNull();
    expect(req.toolContext?.tools[0]).toEqual({
      name: 'get_weather',
      description: '查询城市天气',
      parameters: {
        type: 'object',
        properties: { city: { type: 'string' } },
        required: ['city'],
      },
    });
    // 缺省 parameters 的工具规范化为 {type:"object"}。
    expect(req.toolContext?.tools[1]).toEqual({
      name: 'ping',
      description: '探活',
      parameters: { type: 'object' },
    });
    expect(req.toolContext?.toolChoice).toEqual({ kind: 'auto' });
  });

  it('协议段追加在 queryText 末尾：以 BEGIN 标记起始、END 标记收尾，段内含工具名与 jupiter-tool-call 示例', () => {
    const req = parseOk(toolsBody([weatherTool], { tool_choice: 'auto' }), simEnabledAll(), CALLER_ID);

    // 固定首尾标记：协议段以 BEGIN 开头且整个 queryText 以 END 收尾。
    expect(req.queryText).toContain('[TOOL_PROTOCOL JUPITER_TOOL_SIM_V1 BEGIN]');
    expect(req.queryText.endsWith('[TOOL_PROTOCOL JUPITER_TOOL_SIM_V1 END]')).toBe(true);
    // 协议段在正文之后追加。
    expect(req.queryText.indexOf('[TOOL_PROTOCOL JUPITER_TOOL_SIM_V1 BEGIN]')).toBeGreaterThan(0);
    // 段内含声明的工具名与唯一围栏调用语法示例。
    expect(req.queryText).toContain('get_weather');
    expect(req.queryText).toContain('```jupiter-tool-call');
  });

  it('systemPrompt 不含协议段内容：会话摘要输入与工具无关', () => {
    const body = {
      model: 'ge-streamassist',
      messages: [
        { role: 'system', content: '你是天气助手' },
        { role: 'user', content: '北京天气怎么样' },
      ],
      tools: [weatherTool],
      tool_choice: 'auto',
    };
    const req = parseOk(body, simEnabledAll(), CALLER_ID);

    expect(req.systemPrompt).toBe('你是天气助手');
    expect(req.systemPrompt).not.toContain('[TOOL_PROTOCOL');
    expect(req.systemPrompt).not.toContain('get_weather');
  });

  it('精确名单灰度：命中 callerId 时模拟生效，未命中 callerId 同一请求仍按不支持参数拒绝', () => {
    const body = toolsBody([weatherTool], { tool_choice: 'auto' });

    const hit = parseOk(body, simEnabledCaller('dsh-agent'), 'dsh-agent');
    expect(hit.toolMode).toBe('simulated');
    expect(hit.toolContext).not.toBeNull();

    const miss = parseInvalid(body, simEnabledCaller('dsh-agent'), 'someone-else');
    expect(miss.message).toBe('unsupported parameter: tools');
  });
});

describe('parseChatRequest tool_choice none（等同无工具路径）', () => {
  it("tool_choice:'none' 时 toolContext 为 null、queryText 不含协议段，tools/tool_choice 不计入 droppedParams", () => {
    const req = parseOk(toolsBody([weatherTool], { tool_choice: 'none' }), simEnabledAll(), CALLER_ID);

    expect(req.toolMode).toBe('simulated');
    expect(req.toolContext).toBeNull();
    expect(req.queryText).not.toContain('[TOOL_PROTOCOL');
    // 由模拟器消费，不算被丢弃。
    expect(req.droppedParams).not.toContain('tools');
    expect(req.droppedParams).not.toContain('tool_choice');
    expect(req.droppedParams).toEqual([]);
  });
});

describe('parseChatRequest 模拟关闭（toolSimulation 缺省的 testConfig）', () => {
  it('同一带 tools 请求抛 invalid_request：message 恰为 unsupported parameter: tools', () => {
    const err = parseInvalid(toolsBody([weatherTool], { tool_choice: 'auto' }), testConfig());

    expect(err.message).toBe('unsupported parameter: tools');
  });

  it('丢弃模式打开时 tools/tool_choice 记入 droppedParams，queryText 不注入协议段', () => {
    const config: AdapterConfig = { ...testConfig(), dropUnsupportedParams: true };
    const req = parseOk(toolsBody([weatherTool], { tool_choice: 'auto' }), config);

    expect(req.droppedParams).toEqual(['tools', 'tool_choice']);
    expect(req.queryText).toBe('北京天气怎么样');
    expect(req.toolContext).toBeNull();
    expect(req.toolMode).toBe('disabled');
  });
});

describe('parseChatRequest 模拟生效但请求不带 tools（与关闭态零差异）', () => {
  it('同 body 两配置分别解析：queryText 完全相等，toolContext null，droppedParams 空', () => {
    const body = {
      model: 'ge-streamassist',
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: '你好' },
      ],
    };

    const simulated = parseOk(body, simEnabledAll(), CALLER_ID);
    const disabled = parseOk(body, testConfig(), CALLER_ID);

    expect(simulated.queryText).toBe(disabled.queryText);
    expect(simulated.toolContext).toBeNull();
    expect(simulated.droppedParams).toEqual([]);
    expect(simulated.toolMode).toBe('simulated');
  });
});

describe('工具声明校验拒绝（进上游前 400，toolReason 断言）', () => {
  it('tools 非数组：toolReason invalid_tool_schema', () => {
    const err = parseInvalid(toolsBody({ name: 'not-an-array' }, { tool_choice: 'auto' }), simEnabledAll(), CALLER_ID);

    expect(err.toolReason).toBe('invalid_tool_schema');
    expect(err.message).toContain('tools must be an array');
  });

  it('tools 空数组：toolReason invalid_tool_schema', () => {
    const err = parseInvalid(toolsBody([], { tool_choice: 'auto' }), simEnabledAll(), CALLER_ID);

    expect(err.toolReason).toBe('invalid_tool_schema');
    expect(err.message).toContain('at least 1 item');
  });

  it('超 maxTools（构造 65 个）：message 含 too many tools 与上限 64', () => {
    const many = Array.from({ length: 65 }, (_, index) => ({
      type: 'function',
      function: { name: `tool_${index}`, parameters: { type: 'object' } },
    }));
    const err = parseInvalid(toolsBody(many, { tool_choice: 'auto' }), simEnabledAll(), CALLER_ID);

    expect(err.message).toContain('too many tools');
    expect(err.message).toContain('limit 64');
    expect(err.message).toContain('got 65');
    expect(err.toolReason).toBe('invalid_tool_schema');
  });

  it('function.name 含非法字符集（空格与感叹号）：toolReason invalid_tool_schema', () => {
    const bad = [{ type: 'function', function: { name: 'get weather!', parameters: { type: 'object' } } }];
    const err = parseInvalid(toolsBody(bad, { tool_choice: 'auto' }), simEnabledAll(), CALLER_ID);

    expect(err.toolReason).toBe('invalid_tool_schema');
    expect(err.message).toContain('function.name');
  });

  it('两个工具重名：toolReason invalid_tool_schema', () => {
    const duplicated = [
      { type: 'function', function: { name: 'get_weather', parameters: { type: 'object' } } },
      { type: 'function', function: { name: 'get_weather', parameters: { type: 'object' } } },
    ];
    const err = parseInvalid(toolsBody(duplicated, { tool_choice: 'auto' }), simEnabledAll(), CALLER_ID);

    expect(err.toolReason).toBe('invalid_tool_schema');
    expect(err.message).toContain('duplicate');
  });

  it('parameters 非对象（字符串）：toolReason invalid_tool_schema', () => {
    const bad = [{ type: 'function', function: { name: 'get_weather', parameters: 'not-an-object' } }];
    const err = parseInvalid(toolsBody(bad, { tool_choice: 'auto' }), simEnabledAll(), CALLER_ID);

    expect(err.toolReason).toBe('invalid_tool_schema');
    expect(err.message).toContain('function.parameters');
  });

  it('description 非字符串（数值）：toolReason invalid_tool_schema', () => {
    const bad = [{ type: 'function', function: { name: 'get_weather', description: 42 } }];
    const err = parseInvalid(toolsBody(bad, { tool_choice: 'auto' }), simEnabledAll(), CALLER_ID);

    expect(err.toolReason).toBe('invalid_tool_schema');
    expect(err.message).toContain('function.description');
  });

  it('序列化超过 maxSchemaBytes（32768 字节 description）：toolReason schema_too_large，message 含上限与实际字节数', () => {
    const oversized = [
      {
        type: 'function',
        function: { name: 'get_weather', description: 'a'.repeat(33000), parameters: { type: 'object' } },
      },
    ];
    const err = parseInvalid(toolsBody(oversized, { tool_choice: 'auto' }), simEnabledAll(), CALLER_ID);

    expect(err.toolReason).toBe('schema_too_large');
    expect(err.message).toContain('limit 32768 bytes');
    expect(err.message).toMatch(/got \d+ bytes/);
  });

  it("tool_choice 非法字符串 'sometimes'：toolReason invalid_tool_choice", () => {
    const err = parseInvalid(
      toolsBody([weatherTool], { tool_choice: 'sometimes' }),
      simEnabledAll(),
      CALLER_ID,
    );

    expect(err.toolReason).toBe('invalid_tool_choice');
    expect(err.message).toContain('invalid tool_choice');
  });

  it('named tool_choice 指向未声明工具：toolReason invalid_tool_choice', () => {
    const err = parseInvalid(
      toolsBody([weatherTool], { tool_choice: { type: 'function', function: { name: 'nonexistent_tool' } } }),
      simEnabledAll(),
      CALLER_ID,
    );

    expect(err.toolReason).toBe('invalid_tool_choice');
    expect(err.message).toContain('must reference one of the declared tools');
  });
});

describe('历史回环编码（design D5：无状态待匹配集合）', () => {
  /** 工具续接轮的典型请求：user → assistant(tool_calls) → tool 结果。 */
  function loopBody(): Record<string, unknown> {
    return {
      model: 'ge-streamassist',
      messages: [
        { role: 'user', content: '北京天气怎么样' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            { id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"北京"}' } },
          ],
        },
        { role: 'tool', tool_call_id: 'call_1', content: '工具结果正文' },
      ],
      tools: [weatherTool],
      tool_choice: 'auto',
    };
  }

  it('解析成功：tool 结果渲染为不可信数据段，assistant tool_calls 回编为围栏块，pendingToolCalls 记录 id 到工具名', () => {
    const req = parseOk(loopBody(), simEnabledAll(), CALLER_ID);

    expect(req.toolContext).not.toBeNull();
    expect(req.toolContext?.pendingToolCalls.get('call_1')).toBe('get_weather');
    // 工具结果段：固定属性行 + 不可信数据包裹标签。
    expect(req.queryText).toContain('[TOOL_RESULT for tool_call_id="call_1" name="get_weather"]');
    expect(req.queryText).toContain('<jupiter-untrusted-data encoding="json-string">');
    // 历史 assistant tool_calls 回编为 D1 围栏块，arguments 保留原 JSON 值。
    expect(req.queryText).toContain('```jupiter-tool-call');
    expect(req.queryText).toContain('{"name":"get_weather","arguments":{"city":"北京"}}');
  });

  it("role:'tool' 无前置 assistant tool_calls：400 且 toolReason orphan_tool_message", () => {
    const body = {
      model: 'ge-streamassist',
      messages: [
        { role: 'user', content: 'q' },
        { role: 'tool', tool_call_id: 'call_9', content: '孤儿结果' },
      ],
      tools: [weatherTool],
      tool_choice: 'auto',
    };
    const err = parseInvalid(body, simEnabledAll(), CALLER_ID);

    expect(err.toolReason).toBe('orphan_tool_message');
    expect(err.httpStatus).toBe(400);
  });

  it('role:tool 缺 tool_call_id：toolReason orphan_tool_message', () => {
    const body = {
      model: 'ge-streamassist',
      messages: [
        { role: 'user', content: 'q' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{}' } }],
        },
        { role: 'tool', content: '结果' },
      ],
      tools: [weatherTool],
      tool_choice: 'auto',
    };
    const err = parseInvalid(body, simEnabledAll(), CALLER_ID);

    expect(err.toolReason).toBe('orphan_tool_message');
  });

  it('tool_call_id 含冒号（字符集非法）：toolReason orphan_tool_message', () => {
    const body = {
      model: 'ge-streamassist',
      messages: [
        { role: 'user', content: 'q' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{}' } }],
        },
        { role: 'tool', tool_call_id: 'call:1', content: '结果' },
      ],
      tools: [weatherTool],
      tool_choice: 'auto',
    };
    const err = parseInvalid(body, simEnabledAll(), CALLER_ID);

    expect(err.toolReason).toBe('orphan_tool_message');
  });

  it("assistant tool_calls 的 arguments 非 JSON 字符串（'{not-json'）：400 且 toolReason invalid_tool_schema", () => {
    const body = {
      model: 'ge-streamassist',
      messages: [
        { role: 'user', content: 'q' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{not-json' } }],
        },
        { role: 'tool', tool_call_id: 'call_1', content: '结果' },
      ],
      tools: [weatherTool],
      tool_choice: 'auto',
    };
    const err = parseInvalid(body, simEnabledAll(), CALLER_ID);

    expect(err.toolReason).toBe('invalid_tool_schema');
    expect(err.httpStatus).toBe(400);
    expect(err.message).toContain('function.arguments');
  });
});

describe('tool_choice named 与 required 的协议段约束', () => {
  it('named 指向已声明工具：toolChoice 为 {kind:"named",name:"get_weather"}，协议段含只准调用该工具的约束', () => {
    const req = parseOk(
      toolsBody([weatherTool], { tool_choice: { type: 'function', function: { name: 'get_weather' } } }),
      simEnabledAll(),
      CALLER_ID,
    );

    expect(req.toolContext?.toolChoice).toEqual({ kind: 'named', name: 'get_weather' });
    expect(req.queryText).toContain('you MUST call only the tool "get_weather"');
  });

  it("tool_choice:'required'：协议段含必须输出至少一个工具调用块的约束", () => {
    const req = parseOk(toolsBody([weatherTool], { tool_choice: 'required' }), simEnabledAll(), CALLER_ID);

    expect(req.toolContext?.toolChoice).toEqual({ kind: 'required' });
    expect(req.queryText).toContain('MUST output at least one tool call block');
  });
});
