/**
 * 执行编排×工具模拟的结构化事件序列测试（add-adapter-tool-simulation design D8）。
 * 事件字段集合固定、低基数枚举、工具名默认只记哈希；事件序列按阶段断言：
 * request_encoded → calls_emitted / parse_recovered；请求侧拒绝记 request_rejected。
 */
import { describe, expect, it } from 'vitest';

import type { AdapterConfig } from '../../src/config.js';
import { createFakeSelector } from '../../src/identity/fake.js';
import {
  executeAssist,
  type ExecuteDeps,
  type ExecuteInput,
  type ExecutorEvent,
} from '../../src/executor/assist-executor.js';
import type { ToolSimulationEvent } from '../../src/protocol/tool-simulation/events.js';
import { toolNameRef } from '../../src/protocol/tool-simulation/tool-result.js';
import { StaticTokenCredentialProvider } from '../../src/upstream/credentials.js';

/** 测试配置：模拟开启、全量灰度；nameLogAllowlist 由用例覆写。 */
function simConfig(overrides?: Partial<NonNullable<AdapterConfig['toolSimulation']>>): AdapterConfig {
  return {
    port: 0,
    projectId: 'proj-1',
    location: 'global',
    appId: 'app-1',
    assistantId: 'assist-1',
    upstreamTimeoutMs: 300000,
    maxRetries: 1,
    modelMap: { 'ge-streamassist': '' },
    bearerToken: 'fake-bearer-token',
    toolSimulation: {
      enabled: true,
      callers: ['*'],
      maxTools: 64,
      maxSchemaBytes: 32768,
      nameLogAllowlist: [],
      ...overrides,
    },
  };
}

/** sseData/textFrame/streamResponse 与 assist-executor.test.ts 同款。 */
function sseData(json: string): string {
  return `data: ${json}\n\n`;
}

function textFrame(text: string): string {
  return sseData(JSON.stringify({ answer: { replies: [{ groundedContent: { content: { text } } }] } }));
}

function thoughtFrame(text: string): string {
  return sseData(
    JSON.stringify({
      answer: { replies: [{ groundedContent: { content: { thought: true, text } } }] },
    }),
  );
}

function streamResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

const DECLARED_TOOLS = [
  { type: 'function', function: { name: 'get_weather', parameters: { type: 'object', properties: {} } } },
];

/** 组装 deps + input：上游 SSE chunks 与 body 可注入，onToolEvent 采集进数组。 */
function makeHarness(options: {
  chunks: string[];
  body: unknown;
  config?: AdapterConfig;
}): { events: ToolSimulationEvent[]; frames: string[]; errors: Error[] } {
  const toolEvents: ToolSimulationEvent[] = [];
  const deps: ExecuteDeps = {
    fetchImpl: () => Promise.resolve(streamResponse(options.chunks)),
    provider: new StaticTokenCredentialProvider('fake-bearer-token'),
    selector: createFakeSelector(),
    config: options.config ?? simConfig(),
    onLedger: () => {},
    metrics: { observeAttempt: () => {} },
    onToolEvent: (event) => toolEvents.push(event),
  };
  const input: ExecuteInput = {
    callerId: 'caller-1',
    model: 'ge-streamassist',
    body: options.body,
    correlationId: 'corr-1',
    signal: new AbortController().signal,
  };
  const frames: string[] = [];
  const errors: Error[] = [];
  const generator = executeAssist(deps, input);
  return {
    events: toolEvents,
    frames,
    errors,
    // 生成器在下面立即消费；这里用同步 IIFE 形式保证引用同一份 toolEvents。
    ...collect(generator, frames, errors),
  };
}

/** 消费生成器到 end，把 chunk/error 收进外层数组。 */
function collect(
  generator: AsyncGenerator<ExecutorEvent>,
  frames: string[],
  errors: Error[],
): { promise: Promise<void> } {
  const promise = (async () => {
    for await (const event of generator) {
      if (event.type === 'chunk') frames.push(event.data);
      else if (event.type === 'error') errors.push(event.error);
    }
  })();
  return { promise };
}

const TOOL_BLOCK = '```jupiter-tool-call\n{"calls":[{"name":"get_weather","arguments":{"city":"北京"}}]}\n```';

/** 带声明工具的合法请求体（流式）。 */
function simBody(overrides?: Record<string, unknown>): Record<string, unknown> {
  return {
    model: 'ge-streamassist',
    stream: true,
    messages: [{ role: 'user', content: '查天气' }],
    tools: DECLARED_TOOLS,
    ...overrides,
  };
}

describe('executeAssist × 工具模拟事件序列', () => {
  it('流式合法块：request_encoded → calls_emitted，工具名只记哈希', async () => {
    const harness = makeHarness({
      chunks: [textFrame('before\n'), textFrame(TOOL_BLOCK)],
      body: simBody(),
    });
    await harness.promise;

    expect(harness.events).toHaveLength(2);
    const [encoded, emitted] = harness.events;
    expect(encoded?.phase).toBe('request_encoded');
    expect(encoded?.outcome).toBe('ok');
    expect(encoded?.toolRefs).toEqual([toolNameRef('get_weather')]);
    expect(JSON.stringify(encoded)).not.toContain('get_weather');
    expect(emitted?.phase).toBe('calls_emitted');
    expect(emitted?.outcome).toBe('ok');
    expect(emitted?.callCount).toBe(1);
    // 事件字段集合固定（无白名单明文时九个键）。
    expect(Object.keys(encoded ?? {}).sort()).toEqual(
      ['callCount', 'callerId', 'correlationId', 'model', 'msg', 'outcome', 'phase', 'toolCountBucket', 'toolRefs'],
    );
    expect(encoded?.toolCountBucket).toBe('1');
    // 帧里有 tool_calls delta 与 finish tool_calls。
    const allFrames = harness.frames.join('');
    expect(allFrames).toContain('"tool_calls"');
    expect(allFrames).toContain('"finish_reason":"tool_calls"');
    expect(allFrames).not.toContain('jupiter-tool-call');
  });

  it('白名单命中：toolName 明文出现', async () => {
    const harness = makeHarness({
      chunks: [textFrame(TOOL_BLOCK)],
      body: simBody(),
      config: simConfig({ nameLogAllowlist: ['get_weather'] }),
    });
    await harness.promise;

    for (const event of harness.events) {
      expect(event.toolName).toBe('get_weather');
      expect(event.toolRefs).toEqual([toolNameRef('get_weather')]);
    }
  });

  it('流式畸形块：request_encoded → parse_recovered(malformed_json)，无 calls_emitted', async () => {
    const harness = makeHarness({
      chunks: [textFrame('```jupiter-tool-call\n{"calls":nope}\n```')],
      body: simBody(),
    });
    await harness.promise;

    expect(harness.events.map((event) => [event.phase, event.outcome])).toEqual([
      ['request_encoded', 'ok'],
      ['parse_recovered', 'malformed_json'],
    ]);
    expect(harness.frames.join('')).toContain('"finish_reason":"stop"');
  });

  it('流式未知工具块：parse_recovered(unknown_tool) 且哈希指向被拒工具名', async () => {
    const harness = makeHarness({
      chunks: [textFrame('```jupiter-tool-call\n{"calls":[{"name":"not_declared","arguments":{}}]}\n```')],
      body: simBody(),
    });
    await harness.promise;

    const recovered = harness.events[1];
    expect(recovered?.phase).toBe('parse_recovered');
    expect(recovered?.outcome).toBe('unknown_tool');
    expect(recovered?.toolRefs).toEqual([toolNameRef('not_declared')]);
  });

  it('非流式合法块：同样产出 request_encoded → calls_emitted', async () => {
    const harness = makeHarness({
      chunks: [textFrame(TOOL_BLOCK)],
      body: simBody({ stream: false }),
    });
    await harness.promise;

    expect(harness.events.map((event) => event.phase)).toEqual(['request_encoded', 'calls_emitted']);
    expect(harness.frames.join('')).toContain('"tool_calls"');
  });

  it('请求侧拒绝（非法声明）：request_rejected(invalid_tool_schema)，桶为 0', async () => {
    const harness = makeHarness({
      chunks: [textFrame('unreachable')],
      body: simBody({ tools: 'nope' }),
    });
    await harness.promise;

    expect(harness.events).toHaveLength(1);
    const rejected = harness.events[0];
    expect(rejected?.phase).toBe('request_rejected');
    expect(rejected?.outcome).toBe('invalid_tool_schema');
    expect(rejected?.toolCountBucket).toBe('0');
    expect(harness.errors).toHaveLength(1);
  });

  it('模拟关闭（config 未带 toolSimulation）：全程零工具事件', async () => {
    const plainConfig = simConfig();
    delete (plainConfig as Partial<AdapterConfig>).toolSimulation;
    const harness = makeHarness({
      chunks: [textFrame('hello')],
      body: { model: 'ge-streamassist', stream: true, messages: [{ role: 'user', content: '你好' }] },
      config: plainConfig,
    });
    await harness.promise;

    expect(harness.events).toEqual([]);
    expect(harness.frames.join('')).toContain('"finish_reason":"stop"');
  });

  it('thought 通道讨论工具 JSON 不构成调用：无 calls_emitted、finish stop', async () => {
    const harness = makeHarness({
      chunks: [thoughtFrame(TOOL_BLOCK)],
      body: simBody(),
    });
    await harness.promise;

    expect(harness.events.map((event) => event.phase)).toEqual(['request_encoded']);
    expect(harness.frames.join('')).toContain('"finish_reason":"stop"');
    expect(harness.frames.join('')).not.toContain('"tool_calls"');
  });

  it('无工具请求（模拟开启）：零工具事件，正文照常透传', async () => {
    const harness = makeHarness({
      chunks: [textFrame('plain answer')],
      body: { model: 'ge-streamassist', stream: true, messages: [{ role: 'user', content: '你好' }] },
    });
    await harness.promise;

    expect(harness.events).toEqual([]);
    expect(harness.frames.join('')).toContain('plain answer');
  });
});
