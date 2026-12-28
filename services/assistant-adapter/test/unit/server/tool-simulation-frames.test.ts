import { hashApiKeySecret, type AdmissionRedis } from '@jupiter/admission';
import { describe, expect, it } from 'vitest';

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Pool } from 'pg';

import type { AdapterConfig, ToolSimulationConfig } from '../../../src/config.js';
import type { AttemptLedgerEvent } from '../../../src/executor/assist-executor.js';
import { createFakeSelector } from '../../../src/identity/fake.js';
import { buildAdapterApp } from '../../../src/server/app.js';
import type { FetchLike } from '../../../src/upstream/client.js';
import { StaticTokenCredentialProvider } from '../../../src/upstream/credentials.js';

/**
 * 工具调用模拟的 HTTP 帧契约测试（add-adapter-tool-simulation design D4/D9、任务 2.5）。
 *
 * 装配方式照抄同目录 app.test.ts：假 Pool（按 SQL 特征路由夹具行）、假
 * AdmissionRedis（内存实现脚本命令）、fake selector、假上游 fetch（即时完整 SSE）。
 * 差异只有 config：携带 toolSimulation 灰度配置，让带 tools 请求走模拟语义。
 *
 * 覆盖五类场景：
 * 1. 流式 + 模拟生效：上游 text 输出合法围栏块 → delta.tool_calls 帧 +
 *    finish_reason 'tool_calls' + x-jupiter-tool-calling 响应头 + 正文无围栏原文；
 * 2. 非流式 + 模拟生效：message.tool_calls 数组、content null、finish 'tool_calls'；
 * 3. 恢复路径：畸形 JSON 块原文（含围栏）作为普通 content 下发、finish 'stop'；
 * 4. 关闭态：缺省 400 点名 tools；丢弃模式放行且头为 disabled、finish 'stop'；
 * 5. /v1/models capabilities.tool_calling 随灰度结论取 simulated|disabled。
 *
 * 场景 1/2/3 的完整响应体经随机值归一化后做文件快照（任务 2.5）：快照文件位于
 * test/fixtures/tool-probe/snapshots/，是 dsh/New API 联调前的离线帧契约；
 * 首次运行由 vitest 自动生成，再跑一遍确认稳定。
 */

const VALID_SECRET = `sk-seat-${'a'.repeat(32)}.${'A'.repeat(43)}`;
const KEY_HASH = hashApiKeySecret(VALID_SECRET);

const API_KEY_ROW = {
  key_id: 'k-1',
  caller_id: 'caller-1',
  key_prefix: 'sk-seat-fixture',
  key_hash: KEY_HASH,
  status: 'active',
  expires_at: null,
  last_used_at: null,
  created_at: new Date('2026-01-01T00:00:00Z'),
  revoked_at: null,
};

const CALLER_ROW = {
  caller_id: 'caller-1',
  display_name: 'Caller One',
  owner: 'team-a',
  status: 'enabled',
  rpm_limit: 60,
  max_concurrency: 4,
  allowed_cidrs: [] as string[],
  created_at: new Date('2026-01-01T00:00:00Z'),
  updated_at: new Date('2026-02-01T00:00:00Z'),
};

const PATTERN_ROW = {
  caller_id: 'caller-1',
  pattern: 'ge-streamassist',
  created_at: new Date('2026-01-01T00:00:00Z'),
};

/** 任务指定的模拟生效灰度配置：全 caller 开启，上限取缺省口径。 */
const SIMULATED_CONFIG: ToolSimulationConfig = {
  enabled: true,
  callers: ['*'],
  maxTools: 64,
  maxSchemaBytes: 32768,
  nameLogAllowlist: [],
};

function testConfig(options: {
  toolSimulation?: ToolSimulationConfig;
  dropUnsupportedParams?: boolean;
}): AdapterConfig {
  return {
    port: 0,
    projectId: 'proj-1',
    location: 'global',
    appId: 'app-1',
    assistantId: 'assist-1',
    upstreamTimeoutMs: 300000,
    maxRetries: 1,
    modelMap: { 'ge-streamassist': 'model-id-1' },
    bearerToken: 'fake-bearer-token',
    databaseUrl: 'postgres://fixture.invalid/seat',
    redisUrl: 'redis://fixture.invalid/0',
    trustedProxyCidrs: [],
    dropUnsupportedParams: options.dropUnsupportedParams ?? false,
    // 字段整体缺省 = 手工构造配置的「关闭」语义（config.ts 安全缺省）。
    ...(options.toolSimulation !== undefined ? { toolSimulation: options.toolSimulation } : {}),
  };
}

/** GE SSE 单事件 data 行文本（app.test.ts 夹具同款结构）。 */
function geEvent(json: Record<string, unknown>): string {
  return `data: ${JSON.stringify(json)}\n\n`;
}

/** GE text 事件帧。 */
function textFrame(text: string): string {
  return geEvent({ answer: { replies: [{ groundedContent: { content: { text } } }] } });
}

/** 即时完整下发的假上游 2xx SSE Response。 */
function sseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

/** 假 AdmissionRedis：内存实现四个脚本命令（app.test.ts 同款简化版）。 */
function createFakeAdmissionRedis(): AdmissionRedis {
  const redis = {
    async rpmConsume(): Promise<[number, number]> {
      return [1, 0];
    },
    async concurrencyAcquire(): Promise<[number, number]> {
      return [1, 0];
    },
    async concurrencyRenew(): Promise<number> {
      return 1;
    },
    async hdel(): Promise<number> {
      return 1;
    },
  };
  return redis as unknown as AdmissionRedis;
}

/** 本文件夹具的装配选项。 */
interface HarnessOptions {
  toolSimulation?: ToolSimulationConfig;
  dropUnsupportedParams?: boolean;
  /** 上游 fetch 实现；缺省为一次性完整 SSE 成功流（body 由上游 body 属性给定）。 */
  fetchImpl?: FetchLike;
}

interface Harness {
  app: ReturnType<typeof buildAdapterApp>;
  upstreamCalls: Array<{ url: string; init?: RequestInit }>;
}

/** 组装一套内存依赖、带工具模拟配置的 adapter 应用（准入链放行 caller-1）。 */
function createHarness(options: HarnessOptions = {}): Harness {
  const pool = {
    query: async (sql: string) => {
      if (sql.includes('FROM api_keys WHERE')) return { rows: [API_KEY_ROW] };
      if (sql.startsWith('UPDATE api_keys')) return { rows: [] };
      if (sql.includes('FROM callers WHERE')) return { rows: [CALLER_ROW] };
      if (sql.includes('FROM caller_models')) return { rows: [PATTERN_ROW] };
      throw new Error(`fake pool: unexpected query: ${sql.slice(0, 60)}`);
    },
  } as unknown as Pool;

  const upstreamCalls: Array<{ url: string; init?: RequestInit }> = [];
  const upstream: FetchLike = (url, init) => {
    upstreamCalls.push({ url, init });
    return (
      options.fetchImpl ?? (() => Promise.resolve(sseResponse([textFrame('你好，世界')])))
    )(url, init);
  };

  const app = buildAdapterApp({
    pool,
    redis: createFakeAdmissionRedis(),
    config: testConfig({
      toolSimulation: options.toolSimulation,
      dropUnsupportedParams: options.dropUnsupportedParams,
    }),
    identitySelector: createFakeSelector(),
    executor: {
      fetchImpl: upstream,
      provider: new StaticTokenCredentialProvider('fake-bearer-token'),
      onLedger: () => {},
      metrics: { observeAttempt: () => {} },
    },
  });
  return { app, upstreamCalls };
}

/** 发起带工具声明的 chat 注入请求；tools 缺省为合法的 get_weather 声明。 */
function injectChat(
  app: Harness['app'],
  options: {
    stream?: boolean;
    tools?: unknown;
    toolChoice?: unknown;
    extraBody?: Record<string, unknown>;
  } = {}
) {
  const body: Record<string, unknown> = {
    model: 'ge-streamassist',
    stream: options.stream ?? false,
    messages: [{ role: 'user', content: 'hi' }],
  };
  if (options.tools !== undefined) body.tools = options.tools;
  if (options.toolChoice !== undefined) body.tool_choice = options.toolChoice;
  Object.assign(body, options.extraBody);
  return app.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${VALID_SECRET}`,
    },
    payload: body,
  });
}

const WEATHER_TOOL = {
  type: 'function',
  function: {
    name: 'get_weather',
    description: 'query current weather for a city',
    parameters: {
      type: 'object',
      properties: { city: { type: 'string' } },
      required: ['city'],
    },
  },
};

/** D1 围栏块（上游 text 通道里的合法调用语法）。 */
const WEATHER_TOOL_BLOCK =
  '```jupiter-tool-call\n{"calls":[{"name":"get_weather","arguments":{"city":"北京"}}]}\n```';

/** 从 inject 响应体解析 SSE data 载荷序列（含 [DONE]）。 */
function ssePayloads(body: string): string[] {
  return body
    .split('\n\n')
    .filter((line) => line.startsWith('data: '))
    .map((line) => line.slice('data: '.length));
}

/** 快照归一化（任务 2.5）：chatId / created / adapter 调用 id 三类随机值固定化。 */
function normalizeForSnapshot(body: string): string {
  return body
    .replaceAll(/chatcmpl-[0-9a-f]{12}/g, 'chatcmpl-000000000000')
    .replaceAll(/"created":\d+/g, '"created":1700000000')
    .replaceAll(/call_jup_[0-9a-f]{12}/g, 'call_jup_000000000000');
}

/** 快照文件目录：test/fixtures/tool-probe/snapshots/（本文件在 test/unit/server/ 下）。 */
const SNAPSHOT_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../fixtures/tool-probe/snapshots'
);

describe('流式 + 模拟生效：上游围栏块转 OpenAI tool_calls 帧（design D4）', () => {
  it('合法块 → delta.tool_calls 帧、finish tool_calls、simulated 头、正文无围栏原文', async () => {
    const harness = createHarness({
      toolSimulation: SIMULATED_CONFIG,
      fetchImpl: () =>
        Promise.resolve(sseResponse([textFrame(`我来帮你查询。\n\n${WEATHER_TOOL_BLOCK}`)])),
    });

    const res = await injectChat(harness.app, {
      stream: true,
      tools: [WEATHER_TOOL],
      toolChoice: 'auto',
    });

    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/event-stream');
    // design D9：模式头标注本请求的模拟结论。
    expect(res.headers['x-jupiter-tool-calling']).toBe('simulated');

    const payloads = ssePayloads(res.body);
    expect(payloads[payloads.length - 1]).toBe('[DONE]');
    const chunks = payloads
      .slice(0, -1)
      .map((payload) => JSON.parse(payload) as Record<string, any>);

    // 首帧 role，收尾帧 finish_reason 'tool_calls'，中间恰好一个 tool_calls 帧。
    expect(chunks[0]?.choices?.[0]?.delta).toEqual({ role: 'assistant' });
    const finish = chunks[chunks.length - 1];
    expect(finish?.choices?.[0]?.finish_reason).toBe('tool_calls');
    expect(finish?.choices?.[0]?.delta).toEqual({});

    const toolCallFrames = chunks.filter(
      (chunk) => chunk.choices?.[0]?.delta?.tool_calls !== undefined
    );
    expect(toolCallFrames).toHaveLength(1);
    const toolCall = toolCallFrames[0]?.choices?.[0]?.delta?.tool_calls?.[0];
    expect(toolCall).toMatchObject({
      index: 0,
      type: 'function',
      function: {
        name: 'get_weather',
        // arguments 是完整 JSON 字符串片段（design D4：adapter 持有完整对象）。
        arguments: '{"city":"北京"}',
      },
    });
    expect(toolCall?.id).toMatch(/^call_jup_[0-9a-f]{12}$/);

    // 围栏与块 JSON 只以 tool_calls 帧存在，绝不出现在 content 正文（零标记泄漏）。
    expect(res.body).not.toContain('```');
    expect(res.body).not.toContain('jupiter-tool-call');

    // 安全正文照常透传（首块之前的文本）。
    const content = chunks
      .map((chunk) => chunk.choices?.[0]?.delta?.content)
      .filter((text) => typeof text === 'string')
      .join('');
    expect(content).toBe('我来帮你查询。\n\n');
  });

  it('快照：完整 SSE 响应体（归一化随机值）固定为离线帧契约', async () => {
    const harness = createHarness({
      toolSimulation: SIMULATED_CONFIG,
      fetchImpl: () =>
        Promise.resolve(sseResponse([textFrame(`我来帮你查询。\n\n${WEATHER_TOOL_BLOCK}`)])),
    });

    const res = await injectChat(harness.app, {
      stream: true,
      tools: [WEATHER_TOOL],
      toolChoice: 'auto',
    });
    expect(res.statusCode).toBe(200);

    await expect(normalizeForSnapshot(res.body)).toMatchFileSnapshot(
      path.join(SNAPSHOT_DIR, 'stream-tool-calls.sse')
    );
  });
});

describe('非流式 + 模拟生效：message.tool_calls 聚合（design D4）', () => {
  it('合法块 → tool_calls 数组、content null、finish tool_calls、simulated 头', async () => {
    const harness = createHarness({
      toolSimulation: SIMULATED_CONFIG,
      fetchImpl: () =>
        Promise.resolve(sseResponse([textFrame(`我来帮你查询。\n\n${WEATHER_TOOL_BLOCK}`)])),
    });

    const res = await injectChat(harness.app, {
      stream: false,
      tools: [WEATHER_TOOL],
      toolChoice: 'auto',
    });

    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('application/json');
    expect(res.headers['x-jupiter-tool-calling']).toBe('simulated');

    const completion = res.json();
    expect(completion.object).toBe('chat.completion');
    expect(completion.choices[0].finish_reason).toBe('tool_calls');
    expect(completion.choices[0].message.content).toBeNull();
    expect(completion.choices[0].message.tool_calls).toEqual([
      {
        id: expect.stringMatching(/^call_jup_[0-9a-f]{12}$/),
        type: 'function',
        function: { name: 'get_weather', arguments: '{"city":"北京"}' },
      },
    ]);
  });

  it('快照：完整 JSON 响应体（归一化随机值）固定为离线帧契约', async () => {
    const harness = createHarness({
      toolSimulation: SIMULATED_CONFIG,
      fetchImpl: () =>
        Promise.resolve(sseResponse([textFrame(`我来帮你查询。\n\n${WEATHER_TOOL_BLOCK}`)])),
    });

    const res = await injectChat(harness.app, {
      stream: false,
      tools: [WEATHER_TOOL],
      toolChoice: 'auto',
    });
    expect(res.statusCode).toBe(200);

    await expect(normalizeForSnapshot(res.body)).toMatchFileSnapshot(
      path.join(SNAPSHOT_DIR, 'non-stream-tool-calls.json')
    );
  });
});

describe('恢复路径：畸形块原文还原为 content（design D7）', () => {
  it('畸形 JSON 块 → 原文含围栏作为普通 content、finish stop、仍 200', async () => {
    // 截断的 JSON：块语法完整（围栏成对），块体 JSON.parse 失败 → malformed_json。
    const malformedBlock =
      '```jupiter-tool-call\n{"calls":[{"name":"get_weather","arguments":{"city":\n```';
    const upstreamText = `我先看看。\n\n${malformedBlock}\n好了。`;
    const harness = createHarness({
      toolSimulation: SIMULATED_CONFIG,
      fetchImpl: () => Promise.resolve(sseResponse([textFrame(upstreamText)])),
    });

    const res = await injectChat(harness.app, {
      stream: true,
      tools: [WEATHER_TOOL],
      toolChoice: 'auto',
    });

    expect(res.statusCode).toBe(200);
    expect(res.headers['x-jupiter-tool-calling']).toBe('simulated');

    const payloads = ssePayloads(res.body);
    expect(payloads[payloads.length - 1]).toBe('[DONE]');
    const chunks = payloads
      .slice(0, -1)
      .map((payload) => JSON.parse(payload) as Record<string, any>);

    // 不产生任何 tool_calls 帧；finish_reason 为 stop。
    expect(
      chunks.some((chunk) => chunk.choices?.[0]?.delta?.tool_calls !== undefined)
    ).toBe(false);
    expect(chunks[chunks.length - 1]?.choices?.[0]?.finish_reason).toBe('stop');

    // 内容零丢失：块原文（含围栏）按原文出现在 content 中，其余正文原样保留。
    const content = chunks
      .map((chunk) => chunk.choices?.[0]?.delta?.content)
      .filter((text) => typeof text === 'string')
      .join('');
    expect(content).toBe(upstreamText);
    expect(content).toContain('```jupiter-tool-call\n{"calls":[{"name":"get_weather"');
  });

  it('快照：恢复场景完整 SSE 响应体（归一化随机值）固定为离线帧契约', async () => {
    const malformedBlock =
      '```jupiter-tool-call\n{"calls":[{"name":"get_weather","arguments":{"city":\n```';
    const harness = createHarness({
      toolSimulation: SIMULATED_CONFIG,
      fetchImpl: () =>
        Promise.resolve(sseResponse([textFrame(`我先看看。\n\n${malformedBlock}\n好了。`)])),
    });

    const res = await injectChat(harness.app, {
      stream: true,
      tools: [WEATHER_TOOL],
      toolChoice: 'auto',
    });
    expect(res.statusCode).toBe(200);

    await expect(normalizeForSnapshot(res.body)).toMatchFileSnapshot(
      path.join(SNAPSHOT_DIR, 'stream-recovered-malformed.sse')
    );
  });
});

describe('关闭态：tools 请求维持既有拒绝/丢弃行为（design D2/D9）', () => {
  it('config 无 toolSimulation + 缺省严格模式 → 400 unsupported parameter: tools，上游零调用', async () => {
    const harness = createHarness();

    const res = await injectChat(harness.app, {
      tools: [WEATHER_TOOL],
      toolChoice: 'auto',
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().error.message).toBe('unsupported parameter: tools');
    expect(harness.upstreamCalls).toHaveLength(0);
  });

  it('灰度名单不含该 caller + 丢弃模式 → 放行且 finish stop、x-jupiter-tool-calling=disabled', async () => {
    const harness = createHarness({
      toolSimulation: { ...SIMULATED_CONFIG, callers: ['other-caller'] },
      dropUnsupportedParams: true,
    });

    const res = await injectChat(harness.app, {
      stream: true,
      tools: [WEATHER_TOOL],
      toolChoice: 'auto',
    });

    expect(res.statusCode).toBe(200);
    expect(res.headers['x-jupiter-tool-calling']).toBe('disabled');
    expect(res.headers['x-jupiter-dropped-params']).toBe('tools,tool_choice');

    const payloads = ssePayloads(res.body);
    const chunks = payloads
      .filter((payload) => payload !== '[DONE]')
      .map((payload) => JSON.parse(payload) as Record<string, any>);
    expect(chunks[chunks.length - 1]?.choices?.[0]?.finish_reason).toBe('stop');
    // 关闭态不做块解析：上游原文直接透传为 content。
    const content = chunks
      .map((chunk) => chunk.choices?.[0]?.delta?.content)
      .filter((text) => typeof text === 'string')
      .join('');
    expect(content).toContain('你好，世界');
  });
});

describe('/v1/models：capabilities.tool_calling 随灰度结论（design D9）', () => {
  it('灰度命中 → simulated', async () => {
    const harness = createHarness({ toolSimulation: SIMULATED_CONFIG });

    const res = await harness.app.inject({
      method: 'GET',
      url: '/v1/models',
      headers: { authorization: `Bearer ${VALID_SECRET}` },
    });

    expect(res.statusCode).toBe(200);
    const models = res.json().data as Array<Record<string, unknown>>;
    expect(models.length).toBeGreaterThan(0);
    for (const model of models) {
      expect(model.capabilities).toMatchObject({ tool_calling: 'simulated' });
      expect(model.capabilities).toMatchObject({ input_modalities: ['text'], output_modalities: ['text'] });
    }
  });

  it('未开启模拟 → disabled', async () => {
    const harness = createHarness();

    const res = await harness.app.inject({
      method: 'GET',
      url: '/v1/models',
      headers: { authorization: `Bearer ${VALID_SECRET}` },
    });

    expect(res.statusCode).toBe(200);
    const models = res.json().data as Array<Record<string, unknown>>;
    expect(models.length).toBeGreaterThan(0);
    for (const model of models) {
      expect(model.capabilities).toMatchObject({ tool_calling: 'disabled' });
    }
  });
});
