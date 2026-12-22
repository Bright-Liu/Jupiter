// Task 6（tasks.md 2.3）：运行指标与 /healthz 观测面失败测试。
//
// c) MCP 超时计数按简报 fallback 口径：当前 vendor 未向 shell 暴露 MCP 工具调用超时
//    事件（也无 AGY_SHELL_MCP_TEST_TIMEOUT 注入口），故以单测直接调 metrics 计数 API
//    验证计数器行为；vendor 暴露超时事件后再补 server 接线断言。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { METRIC_NAME_PATTERN } from '@jupiter/contracts';
import { createMetrics } from '../../src/metrics.ts';
import type { RoundEndEvent } from '../../src/round-registry.ts';
import { loadShellConfig } from '../../src/shell-config.ts';
import { startShellServer } from '../../src/server.ts';
import type { ShellServer } from '../../src/server.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(HERE, '..', '..', 'fixtures', 'fake-agy.mjs');

const CATALOG = [
  { modelId: 'gemini-4-carbon-medium', name: 'Gemini 4 Carbon (Medium)' },
  { modelId: 'gemini-4-carbon-high', name: 'Gemini 4 Carbon (High)' },
  { modelId: 'gemini-4-hydrogen-xhigh', name: 'Gemini 4 Hydrogen (XHigh)' },
  { modelId: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen (High)' },
];

async function startServer(overrides: { roundTimeoutMs?: number } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-shell-metrics-'));
  fs.writeFileSync(path.join(dir, 'catalog.json'), JSON.stringify(CATALOG));
  const stateDir = path.join(dir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  process.env.AGY_BIN = FIXTURE;
  process.env.AGY_STATE_DIR = stateDir;
  process.env.AGY_SHELL_IDENTITY_ID = 'it-metrics';
  process.env.AGY_SHELL_IDENTITY_ROOT = dir;
  process.env.AGY_SHELL_PORT = '0';
  if (overrides.roundTimeoutMs !== undefined) {
    process.env.AGY_SHELL_ROUND_TIMEOUT_MS = String(overrides.roundTimeoutMs);
  } else {
    delete process.env.AGY_SHELL_ROUND_TIMEOUT_MS;
  }
  const cfg = loadShellConfig();
  cfg.agy.workingDirectory = dir;
  const server = await startShellServer(cfg);
  return { server, dir };
}

async function chat(port: number, body: unknown, headers: Record<string, string> = {}): Promise<{ status: number; text: string }> {
  const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  return { status: res.status, text: await res.text() };
}

/** 收集 roundEvents 的 sink；返回带等待能力的包装（与 rounds.test.ts 同款）。 */
function collectRoundEvents(server: ShellServer) {
  const events: RoundEndEvent[] = [];
  const waiters: Array<{ match: (e: RoundEndEvent) => boolean; resolve: (e: RoundEndEvent) => void }> = [];
  server.roundEvents.push((event) => {
    events.push(event);
    const idx = waiters.findIndex((w) => w.match(event));
    if (idx >= 0) {
      const [w] = waiters.splice(idx, 1);
      w.resolve(event);
    }
  });
  return {
    events,
    wait: (match: (e: RoundEndEvent) => boolean, timeoutMs: number) =>
      new Promise<RoundEndEvent>((resolve, reject) => {
        const found = events.find(match);
        if (found) { resolve(found); return; }
        const timer = setTimeout(() => reject(new Error(`round event not seen within ${timeoutMs}ms; got ${JSON.stringify(events)}`)), timeoutMs);
        waiters.push({
          match: (e) => { clearTimeout(timer); return match(e); },
          resolve,
        });
      }),
  };
}

function counterValue(metrics: ReturnType<typeof createMetrics>, name: string): number {
  return metrics.snapshot()
    .filter((m) => m.name === name)
    .reduce((acc, m) => acc + (m.value ?? 0), 0);
}

test('a) 回合结束观测 jupiter_request_duration_ms：labels caller_id/channel，观测值非负', async () => {
  const { server } = await startServer();
  const collector = collectRoundEvents(server);
  try {
    const r = await chat(server.port, {
      model: 'gemini-4-carbon',
      messages: [{ role: 'user', content: 'hello' }],
    });
    expect(r.status).toBe(200);
    await collector.wait((e) => e.reason === 'completed', 5_000);

    const duration = server.metrics.snapshot().filter((m) => m.name === 'jupiter_request_duration_ms');
    expect(duration.length).toBeGreaterThanOrEqual(1);
    const entry = duration.find((m) => m.labels.caller_id === 'seat-agent' && m.labels.channel === 'channel2');
    expect(entry, `snapshot: ${JSON.stringify(server.metrics.snapshot())}`).toBeDefined();
    expect(entry!.count).toBeGreaterThanOrEqual(1);
    expect(entry!.sum).toBeGreaterThanOrEqual(0);
    expect(entry!.max).toBeGreaterThanOrEqual(0);
  } finally {
    await server.close();
  }
});

test('b) 显式取消：jupiter_agy_round_cancels_total +1', async () => {
  const { server } = await startServer();
  const collector = collectRoundEvents(server);
  try {
    expect(counterValue(server.metrics, 'jupiter_agy_round_cancels_total')).toBe(0);
    const roundId = `att_${randomUUID()}`;
    void chat(server.port, {
      model: 'gemini-4-carbon',
      stream: true,
      messages: [{ role: 'user', content: 'SIMULATE_SLOW_STREAM' }],
    }, { 'x-jupiter-attempt-id': roundId }).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 80));
    const cancelRes = await fetch(`http://127.0.0.1:${server.port}/internal/rounds/${roundId}/cancel`, { method: 'POST' });
    expect(cancelRes.status).toBe(200);
    await collector.wait((e) => e.reason === 'cancelled', 2_000);
    expect(counterValue(server.metrics, 'jupiter_agy_round_cancels_total')).toBe(1);
  } finally {
    await server.close();
  }
});

test('c) MCP 超时计数（简报 fallback：直接调计数 API；vendor 尚未暴露超时事件）', () => {
  const metrics = createMetrics();
  expect(counterValue(metrics, 'jupiter_agy_mcp_timeouts_total')).toBe(0);
  metrics.counter('jupiter_agy_mcp_timeouts_total');
  metrics.counter('jupiter_agy_mcp_timeouts_total');
  expect(counterValue(metrics, 'jupiter_agy_mcp_timeouts_total')).toBe(2);
});

test('d) snapshot：含全部已增指标，name 匹配 contracts METRIC_NAME_PATTERN，非法名抛错', async () => {
  const { server } = await startServer();
  const collector = collectRoundEvents(server);
  try {
    const r = await chat(server.port, {
      model: 'gemini-4-carbon',
      messages: [{ role: 'user', content: 'hello' }],
    });
    expect(r.status).toBe(200);
    await collector.wait((e) => e.reason === 'completed', 5_000);

    const snapshot = server.metrics.snapshot();
    expect(snapshot.length).toBeGreaterThanOrEqual(1);
    for (const m of snapshot) {
      expect(METRIC_NAME_PATTERN.test(m.name), `指标名 ${m.name} 不匹配 METRIC_NAME_PATTERN`).toBe(true);
      expect(['counter', 'gauge', 'histogram']).toContain(m.type);
    }
    expect(snapshot.some((m) => m.name === 'jupiter_request_duration_ms')).toBe(true);
  } finally {
    await server.close();
  }
  // 非法指标名（不匹配 jupiter_ 前缀 snake_case 形态）在写入时即抛错。
  const metrics = createMetrics();
  expect(() => metrics.counter('not_jupiter_prefixed')).toThrow();
  expect(() => metrics.observe('jupiter_BadUpper', undefined, 1)).toThrow();
});

test('e) metrics.ts 头注释列出六个待注册指标名（静态断言）', () => {
  const source = fs.readFileSync(path.join(HERE, '..', '..', 'src', 'metrics.ts'), 'utf8');
  for (const name of [
    'jupiter_agy_process_start_failures_total',
    'jupiter_agy_health_failures_total',
    'jupiter_agy_round_cancels_total',
    'jupiter_agy_mcp_timeouts_total',
    'jupiter_agy_usage_missing_total',
    'jupiter_agy_process_rss_bytes',
  ]) {
    expect(source.includes(name), `metrics.ts 头注释缺少待注册指标名 ${name}`).toBe(true);
  }
  expect(source).toContain('METRIC_CATALOG');
});

test('f) /healthz 观测面：identity_id/active_rounds/last_activity_at/usage_missing_total/persisted', async () => {
  const { server } = await startServer();
  const collector = collectRoundEvents(server);
  try {
    const before = await (await fetch(`http://127.0.0.1:${server.port}/healthz`)).json();
    expect(before.identity_id).toBe('it-metrics');
    expect(before.active_rounds).toBe(0);
    expect(before.last_activity_at).toBeNull();
    expect(before.usage_missing_total).toBe(0);
    expect(before.persisted).toBe(false);

    const r = await chat(server.port, {
      model: 'gemini-4-carbon',
      messages: [{ role: 'user', content: 'hello' }],
    });
    expect(r.status).toBe(200);
    await collector.wait((e) => e.reason === 'completed', 5_000);

    const after = await (await fetch(`http://127.0.0.1:${server.port}/healthz`)).json();
    expect(after.active_rounds).toBe(0);
    expect(typeof after.last_activity_at).toBe('string');
    expect(Number.isNaN(Date.parse(after.last_activity_at))).toBe(false);
    expect(after.usage_missing_total).toBe(0);
    expect(after.persisted).toBe(false);
    expect(after.ok).toBe(true);
  } finally {
    await server.close();
  }
});
