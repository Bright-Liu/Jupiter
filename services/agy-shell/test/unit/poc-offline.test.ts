// POC 03 test/offline.test.mjs 的 10 项离线断言移植到 vitest。
// 协议断言与 POC 一一对应；差异仅两处：
// 1. 直接 import src/*.ts 由 vitest 处理，不再先 build 到 dist 再测；
// 2. setup 额外设 AGY_SHELL_IDENTITY_ID / AGY_SHELL_IDENTITY_ROOT（Task 2 起被 shell-config 消费，当前仅占位）。
// 跑的是 fixtures/fake-agy.mjs（真实 agy 协议形状的 ACP 假上游）；无网络、无登录、无配额。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { loadShellConfig } from '../../src/shell-config.ts';
import { startShellServer } from '../../src/server.ts';
import { ChannelBreaker, classifyUpstreamRejection } from '../../src/breaker.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(HERE, '..', '..', 'fixtures', 'fake-agy.mjs');

const CATALOG = [
  { modelId: 'gemini-4-carbon-medium', name: 'Gemini 4 Carbon (Medium)' },
  { modelId: 'gemini-4-carbon-high', name: 'Gemini 4 Carbon (High)' },
  { modelId: 'gemini-4-hydrogen-xhigh', name: 'Gemini 4 Hydrogen (XHigh)' },
  { modelId: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen (High)' },
];

async function startServer(overrides: {
  breaker?: { rateLimitThreshold?: number };
  authToken?: string;
} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-shell-test-'));
  fs.writeFileSync(path.join(dir, 'catalog.json'), JSON.stringify(CATALOG));
  const stateDir = path.join(dir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  process.env.AGY_BIN = FIXTURE;
  process.env.AGY_STATE_DIR = stateDir;
  // Task 2 的身份配置占位：shell-config 现阶段不读，设上无害；ROOT 指向本次测试临时目录。
  process.env.AGY_SHELL_IDENTITY_ID = 'it-fixture';
  process.env.AGY_SHELL_IDENTITY_ROOT = dir;
  // 端口固定 0：由内核分配临时端口，避免用例间串扰 8787。
  process.env.AGY_SHELL_PORT = '0';
  const cfg = loadShellConfig();
  cfg.agy.workingDirectory = dir;
  if (overrides.breaker) Object.assign(cfg.breaker, overrides.breaker);
  if (overrides.authToken) cfg.authToken = overrides.authToken;
  const server = await startShellServer(cfg);
  return { server, dir };
}

const base = (port: number) => `http://127.0.0.1:${port}`;

interface ChatResponse {
  status: number;
  text: string;
  json: any;
}

async function chat(port: number, body: unknown, headers: Record<string, string> = {}): Promise<ChatResponse> {
  const res = await fetch(`${base(port)}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* SSE */ }
  return { status: res.status, text, json };
}

function parseSse(text: string): any[] {
  const frames = text
    .split('\n\n')
    .filter((line) => line.startsWith('data: ') && line !== 'data: [DONE]')
    .map((line) => JSON.parse(line.slice(6)));
  return frames;
}

test('healthz reports ok and breaker state', async () => {
  const { server } = await startServer();
  try {
    const res = await fetch(`${base(server.port)}/healthz`);
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.breaker.frozen).toBe(false);
  } finally {
    await server.close();
  }
});

test('/v1/models lists catalog families from the fake agy', async () => {
  const { server } = await startServer();
  try {
    const res = await fetch(`${base(server.port)}/v1/models`);
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.object).toBe('list');
    expect(body.data.length).toBeGreaterThanOrEqual(2);
    expect(body.data.some((m: any) => String(m.id).startsWith('gemini-4-carbon'))).toBe(true);
  } finally {
    await server.close();
  }
});

test('non-stream completion returns OpenAI shape with usage and stop finish', async () => {
  const { server } = await startServer();
  try {
    const { status, json } = await chat(server.port, {
      model: 'gemini-4-carbon',
      messages: [{ role: 'user', content: 'hello' }],
    });
    expect(status).toBe(200);
    expect(json.object).toBe('chat.completion');
    expect(json.choices[0].finish_reason).toBe('stop');
    expect(json.choices[0].message.content).toMatch(/Session=fake-sess-.* Turn=1/);
    expect(json.usage.prompt_tokens).toBeGreaterThan(0);
    expect(json.usage.completion_tokens).toBeGreaterThan(0);
  } finally {
    await server.close();
  }
});

test('stream completion emits role, deltas, finish_reason, usage and [DONE]', async () => {
  const { server } = await startServer();
  try {
    const res = await fetch(`${base(server.port)}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gemini-4-carbon',
        stream: true,
        stream_options: { include_usage: true },
        messages: [{ role: 'user', content: 'hello' }],
      }),
    });
    const text = await res.text();
    expect(text.endsWith('data: [DONE]\n\n'), 'stream must end with [DONE]').toBe(true);
    const frames = parseSse(text);
    expect(frames[0].choices[0].delta.role).toBe('assistant');
    const content = frames
      .map((f) => f.choices?.[0]?.delta?.content ?? '')
      .join('');
    expect(content).toMatch(/Turn=1/);
    const finishFrame = frames.find((f) => f.choices?.[0]?.finish_reason !== null);
    expect(finishFrame.choices[0].finish_reason).toBe('stop');
    const usageFrame = frames.find((f) => f.usage);
    expect(usageFrame.usage.total_tokens).toBeGreaterThan(0);
  } finally {
    await server.close();
  }
});

test('multi-turn with x-agy-session reuses one hot ACP session (warm incremental)', async () => {
  const { server, dir } = await startServer();
  try {
    const headers = { 'x-agy-session': 'sk-warm' };
    const t1 = await chat(server.port, { model: 'gemini-4-carbon', messages: [{ role: 'user', content: 'one' }] }, headers);
    expect(t1.status).toBe(200);
    expect(t1.json.choices[0].message.content).toMatch(/Turn=1/);
    const t2 = await chat(
      server.port,
      {
        model: 'gemini-4-carbon',
        messages: [
          { role: 'user', content: 'one' },
          { role: 'assistant', content: t1.json.choices[0].message.content },
          { role: 'user', content: 'two' },
        ],
      },
      headers,
    );
    expect(t2.status).toBe(200);
    expect(t2.json.choices[0].message.content).toMatch(/Turn=2/);
    expect(t2.json.choices[0].message.content).not.toContain('<conversation_history>');
    const rpcLog = fs.readFileSync(path.join(dir, 'rpc.log'), 'utf8');
    const newSessions = rpcLog.split('\n').filter((line) => line.startsWith('session/new:')).length;
    expect(newSessions, `expected one hot session for two turns, rpc.log:\n${rpcLog}`).toBe(1);
  } finally {
    await server.close();
  }
});

test('tool loop: parallel tool_calls returned, tool results continue the hot session', async () => {
  const { server } = await startServer();
  try {
    const headers = { 'x-agy-session': 'sk-tools' };
    const tools = [
      { type: 'function', function: { name: 'get_left', description: 'left half', parameters: { type: 'object', properties: { q: { type: 'string' } } } } },
      { type: 'function', function: { name: 'get_right', description: 'right half', parameters: { type: 'object', properties: { q: { type: 'string' } } } } },
    ];
    const r1 = await chat(
      server.port,
      { model: 'gemini-4-carbon', messages: [{ role: 'user', content: 'CALL_PARALLEL_TOOLS' }], tools },
      headers,
    );
    expect(r1.status).toBe(200);
    expect(r1.json.choices[0].finish_reason).toBe('tool_calls');
    const calls = r1.json.choices[0].message.tool_calls;
    expect(calls.length).toBe(2);
    const names = calls.map((c: any) => c.function.name).sort();
    expect(names).toEqual(['get_left', 'get_right']);
    expect(calls.every((c: any) => typeof c.function.arguments === 'string')).toBe(true);

    const t2Messages = [
      { role: 'user', content: 'CALL_PARALLEL_TOOLS' },
      { role: 'assistant', content: null, tool_calls: calls },
      { role: 'tool', tool_call_id: calls.find((c: any) => c.function.name === 'get_left').id, content: 'L' },
      { role: 'tool', tool_call_id: calls.find((c: any) => c.function.name === 'get_right').id, content: 'R' },
    ];
    const r2 = await chat(server.port, { model: 'gemini-4-carbon', messages: t2Messages, tools }, headers);
    expect(r2.status).toBe(200);
    expect(r2.json.choices[0].message.content).toMatch(/Combined=L\+R/);
  } finally {
    await server.close();
  }
});

test('upstream 429 stops on attempt 1 and trips identity cooldown (threshold=1)', async () => {
  const { server } = await startServer({ breaker: { rateLimitThreshold: 1 } });
  try {
    const r1 = await chat(server.port, {
      model: 'gemini-4-carbon',
      messages: [{ role: 'user', content: 'SIMULATE_UPSTREAM_429' }],
    });
    expect(r1.status).toBe(502);
    expect(r1.json.error.message).toMatch(/RESOURCE_EXHAUSTED/);
    expect(r1.json.error.message).toMatch(/attempt 1/);
    expect(r1.text).not.toContain('SHOULD_NEVER_REACH_ATTEMPT_2');
    const r2 = await chat(server.port, { model: 'gemini-4-carbon', messages: [{ role: 'user', content: 'hello' }] });
    expect(r2.status).toBe(503);
    expect(r2.json.error.code).toBe('identity_cooldown');
  } finally {
    await server.close();
  }
});

test('upstream TOS 403 freezes the channel on first occurrence', async () => {
  const { server } = await startServer();
  try {
    const r1 = await chat(server.port, {
      model: 'gemini-4-carbon',
      messages: [{ role: 'user', content: 'SIMULATE_TOS_403' }],
    });
    expect(r1.status).toBe(502);
    expect(r1.json.error.message).toMatch(/TOS_VIOLATION/);
    expect(r1.text).not.toContain('SHOULD_NEVER_REACH_ATTEMPT_2');
    const r2 = await chat(server.port, { model: 'gemini-4-carbon', messages: [{ role: 'user', content: 'hello' }] });
    expect(r2.status).toBe(503);
    expect(r2.json.error.code).toBe('channel_frozen');
  } finally {
    await server.close();
  }
});

test('bearer token auth gates /v1/* when configured', async () => {
  const { server } = await startServer({ authToken: 's3cret' });
  try {
    const denied = await chat(server.port, { model: 'gemini-4-carbon', messages: [{ role: 'user', content: 'hi' }] });
    expect(denied.status).toBe(401);
    const ok = await chat(
      server.port,
      { model: 'gemini-4-carbon', messages: [{ role: 'user', content: 'hi' }] },
      { authorization: 'Bearer s3cret' },
    );
    expect(ok.status).toBe(200);
  } finally {
    await server.close();
  }
});

test('breaker unit: 429 window counting, cooldown, and TOS freeze', () => {
  const breaker = new ChannelBreaker({ windowMs: 60_000, rateLimitThreshold: 2, cooldownMs: 60_000 });
  expect(classifyUpstreamRejection('x RESOURCE_EXHAUSTED (code 429): quota y')).toBe('rate_limit');
  expect(classifyUpstreamRejection('x TOS_VIOLATION (code 403): terms y')).toBe('tos_violation');
  expect(classifyUpstreamRejection('x UNAUTHENTICATED y')).toBe('auth');
  breaker.check();
  breaker.recordRejection('RESOURCE_EXHAUSTED (code 429): first');
  breaker.check();
  breaker.recordRejection('RESOURCE_EXHAUSTED (code 429): second');
  expect(() => breaker.check()).toThrow(/identity_cooldown|cooldown/);
  const frozen = new ChannelBreaker({ windowMs: 1000, rateLimitThreshold: 5, cooldownMs: 1000 });
  frozen.recordRejection('TOS_VIOLATION (code 403): terms');
  expect(frozen.snapshot().frozen).toBe(true);
  expect(() => frozen.check()).toThrow(/frozen/);
});
