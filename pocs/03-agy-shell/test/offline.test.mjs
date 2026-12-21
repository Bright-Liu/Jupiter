// Offline protocol assertions + circuit-breaker drills for agy-shell POC 03.
// Runs the vendored fake-agy fixture (an ACP implementation of the real agy
// protocol shapes) as the "official binary"; no network, no login, no quota.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(HERE, '..', 'fixtures', 'fake-agy.mjs');

const { loadShellConfig } = await import('../dist/shell-config.js');
const { startShellServer } = await import('../dist/server.js');
const { ChannelBreaker, classifyUpstreamRejection } = await import('../dist/breaker.js');

const CATALOG = [
  { modelId: 'gemini-4-carbon-medium', name: 'Gemini 4 Carbon (Medium)' },
  { modelId: 'gemini-4-carbon-high', name: 'Gemini 4 Carbon (High)' },
  { modelId: 'gemini-4-hydrogen-xhigh', name: 'Gemini 4 Hydrogen (XHigh)' },
  { modelId: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen (High)' },
];

async function startServer(overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-shell-test-'));
  fs.writeFileSync(path.join(dir, 'catalog.json'), JSON.stringify(CATALOG));
  const stateDir = path.join(dir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  process.env.AGY_BIN = FIXTURE;
  process.env.AGY_STATE_DIR = stateDir;
  const cfg = loadShellConfig();
  cfg.agy.workingDirectory = dir;
  if (overrides.breaker) Object.assign(cfg.breaker, overrides.breaker);
  if (overrides.authToken) cfg.authToken = overrides.authToken;
  const server = await startShellServer(cfg);
  return { server, dir };
}

const base = (port) => `http://127.0.0.1:${port}`;

async function chat(port, body, headers = {}) {
  const res = await fetch(`${base(port)}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* SSE */ }
  return { status: res.status, text, json };
}

function parseSse(text) {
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
    assert.equal(res.status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.breaker.frozen, false);
  } finally {
    await server.close();
  }
});

test('/v1/models lists catalog families from the fake agy', async () => {
  const { server } = await startServer();
  try {
    const res = await fetch(`${base(server.port)}/v1/models`);
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.object, 'list');
    assert.ok(body.data.length >= 2);
    assert.ok(body.data.some((m) => String(m.id).startsWith('gemini-4-carbon')));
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
    assert.equal(status, 200);
    assert.equal(json.object, 'chat.completion');
    assert.equal(json.choices[0].finish_reason, 'stop');
    assert.match(json.choices[0].message.content, /Session=fake-sess-.* Turn=1/);
    assert.ok(json.usage.prompt_tokens > 0);
    assert.ok(json.usage.completion_tokens > 0);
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
    assert.ok(text.endsWith('data: [DONE]\n\n'), 'stream must end with [DONE]');
    const frames = parseSse(text);
    assert.equal(frames[0].choices[0].delta.role, 'assistant');
    const content = frames
      .map((f) => f.choices?.[0]?.delta?.content ?? '')
      .join('');
    assert.match(content, /Turn=1/);
    const finishFrame = frames.find((f) => f.choices?.[0]?.finish_reason !== null);
    assert.equal(finishFrame.choices[0].finish_reason, 'stop');
    const usageFrame = frames.find((f) => f.usage);
    assert.ok(usageFrame.usage.total_tokens > 0);
  } finally {
    await server.close();
  }
});

test('multi-turn with x-agy-session reuses one hot ACP session (warm incremental)', async () => {
  const { server, dir } = await startServer();
  try {
    const headers = { 'x-agy-session': 'sk-warm' };
    const t1 = await chat(server.port, { model: 'gemini-4-carbon', messages: [{ role: 'user', content: 'one' }] }, headers);
    assert.equal(t1.status, 200);
    assert.match(t1.json.choices[0].message.content, /Turn=1/);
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
    assert.equal(t2.status, 200);
    assert.match(t2.json.choices[0].message.content, /Turn=2/);
    assert.ok(!t2.json.choices[0].message.content.includes('<conversation_history>'), 'warm turn must not cold-replay history');
    const rpcLog = fs.readFileSync(path.join(dir, 'rpc.log'), 'utf8');
    const newSessions = rpcLog.split('\n').filter((line) => line.startsWith('session/new:')).length;
    assert.equal(newSessions, 1, `expected one hot session for two turns, rpc.log:\n${rpcLog}`);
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
    assert.equal(r1.status, 200);
    assert.equal(r1.json.choices[0].finish_reason, 'tool_calls');
    const calls = r1.json.choices[0].message.tool_calls;
    assert.equal(calls.length, 2);
    const names = calls.map((c) => c.function.name).sort();
    assert.deepEqual(names, ['get_left', 'get_right']);
    assert.ok(calls.every((c) => typeof c.function.arguments === 'string'));

    const t2Messages = [
      { role: 'user', content: 'CALL_PARALLEL_TOOLS' },
      { role: 'assistant', content: null, tool_calls: calls },
      { role: 'tool', tool_call_id: calls.find((c) => c.function.name === 'get_left').id, content: 'L' },
      { role: 'tool', tool_call_id: calls.find((c) => c.function.name === 'get_right').id, content: 'R' },
    ];
    const r2 = await chat(server.port, { model: 'gemini-4-carbon', messages: t2Messages, tools }, headers);
    assert.equal(r2.status, 200);
    assert.match(r2.json.choices[0].message.content, /Combined=L\+R/);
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
    assert.equal(r1.status, 502);
    assert.match(r1.json.error.message, /RESOURCE_EXHAUSTED/);
    assert.match(r1.json.error.message, /attempt 1/);
    assert.ok(!r1.text.includes('SHOULD_NEVER_REACH_ATTEMPT_2'), 'harness must cancel before agy attempt 2');
    const r2 = await chat(server.port, { model: 'gemini-4-carbon', messages: [{ role: 'user', content: 'hello' }] });
    assert.equal(r2.status, 503);
    assert.equal(r2.json.error.code, 'identity_cooldown');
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
    assert.equal(r1.status, 502);
    assert.match(r1.json.error.message, /TOS_VIOLATION/);
    assert.ok(!r1.text.includes('SHOULD_NEVER_REACH_ATTEMPT_2'), 'harness must cancel before agy attempt 2');
    const r2 = await chat(server.port, { model: 'gemini-4-carbon', messages: [{ role: 'user', content: 'hello' }] });
    assert.equal(r2.status, 503);
    assert.equal(r2.json.error.code, 'channel_frozen');
  } finally {
    await server.close();
  }
});

test('bearer token auth gates /v1/* when configured', async () => {
  const { server } = await startServer({ authToken: 's3cret' });
  try {
    const denied = await chat(server.port, { model: 'gemini-4-carbon', messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(denied.status, 401);
    const ok = await chat(
      server.port,
      { model: 'gemini-4-carbon', messages: [{ role: 'user', content: 'hi' }] },
      { authorization: 'Bearer s3cret' },
    );
    assert.equal(ok.status, 200);
  } finally {
    await server.close();
  }
});

test('breaker unit: 429 window counting, cooldown, and TOS freeze', () => {
  const breaker = new ChannelBreaker({ windowMs: 60_000, rateLimitThreshold: 2, cooldownMs: 60_000 });
  assert.equal(classifyUpstreamRejection('x RESOURCE_EXHAUSTED (code 429): quota y'), 'rate_limit');
  assert.equal(classifyUpstreamRejection('x TOS_VIOLATION (code 403): terms y'), 'tos_violation');
  assert.equal(classifyUpstreamRejection('x UNAUTHENTICATED y'), 'auth');
  breaker.check();
  breaker.recordRejection('RESOURCE_EXHAUSTED (code 429): first');
  breaker.check();
  breaker.recordRejection('RESOURCE_EXHAUSTED (code 429): second');
  assert.throws(() => breaker.check(), /identity_cooldown|cooldown/);
  const frozen = new ChannelBreaker({ windowMs: 1000, rateLimitThreshold: 5, cooldownMs: 1000 });
  frozen.recordRejection('TOS_VIOLATION (code 403): terms');
  assert.ok(frozen.snapshot().frozen);
  assert.throws(() => frozen.check(), /frozen/);
});
