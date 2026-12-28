// harden-agy-runtime #22：挂起工具回合独立 TTL。
// 到期：挂起 MCP 调用与 ACP prompt 被取消、jupiter_agy_mcp_timeouts_total +1、
// 槽位可接新回合；TTL 内续接成功不计超时（既有 CALL_PARALLEL_TOOLS 两回合形态不回归）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, expect, test } from 'vitest';
import { loadShellConfig } from '../../src/shell-config.ts';
import { startShellServer } from '../../src/server.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(HERE, '..', '..', 'fixtures', 'fake-agy.mjs');
const CATALOG = [{ modelId: 'gemini-4-carbon-medium', name: 'Gemini 4 Carbon (Medium)' }];

const TOOLS = [
  { type: 'function', function: { name: 'get_left', description: 'left', parameters: { type: 'object', properties: {} } } },
  { type: 'function', function: { name: 'get_right', description: 'right', parameters: { type: 'object', properties: {} } } },
];

const envBackup: Record<string, string | undefined> = {};
const tmpDirs: string[] = [];

afterAll(() => {
  for (const [key, value] of Object.entries(envBackup)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

async function startServer(ttlMs?: number) {
  for (const key of ['AGY_BIN', 'AGY_STATE_DIR', 'AGY_SHELL_IDENTITY_ID', 'AGY_SHELL_IDENTITY_ROOT', 'AGY_SHELL_PORT']) {
    envBackup[key] ??= process.env[key];
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ttl-'));
  tmpDirs.push(dir);
  fs.writeFileSync(path.join(dir, 'catalog.json'), JSON.stringify(CATALOG));
  process.env.AGY_BIN = FIXTURE;
  process.env.AGY_STATE_DIR = path.join(dir, 'state');
  fs.mkdirSync(process.env.AGY_STATE_DIR, { recursive: true });
  process.env.AGY_SHELL_IDENTITY_ID = 'it-ttl';
  process.env.AGY_SHELL_IDENTITY_ROOT = dir;
  process.env.AGY_SHELL_PORT = '0';
  const cfg = loadShellConfig();
  cfg.agy.workingDirectory = dir;
  // TTL 是 vendor 配置（ResolvedAgyAcpConfig）；生产形态经 env，直构测试就地注入。
  if (ttlMs !== undefined) cfg.agy.toolPendingTtlMs = ttlMs;
  const server = await startShellServer(cfg);
  return { server, dir };
}

async function chat(
  port: number,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: any }> {
  const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* 非 JSON */ }
  return { status: res.status, json };
}

function mcpTimeoutTotal(snapshot: Array<{ name: string; value?: number }>): number {
  return snapshot.find((m) => m.name === 'jupiter_agy_mcp_timeouts_total')?.value ?? 0;
}

test('TTL 内续接成功：两回合工具流程 200，mcp_timeouts 不计', async () => {
  const { server } = await startServer(60_000); // TTL 远大于测试时长
  const session = 'sess-ttl-inbudget';
  const headers = { 'x-agy-session': session };
  try {
    const r1 = await chat(server.port, {
      model: 'gemini-4-carbon-medium',
      messages: [{ role: 'user', content: 'CALL_PARALLEL_TOOLS' }],
      tools: TOOLS,
    }, headers);
    expect(r1.status).toBe(200);
    expect(r1.json.choices[0].finish_reason).toBe('tool_calls');
    const calls = r1.json.choices[0].message.tool_calls as Array<{ id: string; function: { name: string } }>;
    expect(calls).toHaveLength(2);

    const metrics1 = await (await fetch(`http://127.0.0.1:${server.port}/internal/metrics`)).json();
    const baseline = mcpTimeoutTotal(metrics1);

    const r2 = await chat(server.port, {
      model: 'gemini-4-carbon-medium',
      messages: [
        { role: 'user', content: 'CALL_PARALLEL_TOOLS' },
        { role: 'assistant', content: null, tool_calls: calls },
        { role: 'tool', tool_call_id: calls.find((c) => c.function.name === 'get_left')!.id, content: 'L' },
        { role: 'tool', tool_call_id: calls.find((c) => c.function.name === 'get_right')!.id, content: 'R' },
      ],
      tools: TOOLS,
    }, headers);
    expect(r2.status).toBe(200);
    expect(String(r2.json.choices[0].message.content)).toMatch(/Combined=L\+R/);

    // TTL 内续接完成不计超时。
    const metrics2 = await (await fetch(`http://127.0.0.1:${server.port}/internal/metrics`)).json();
    expect(mcpTimeoutTotal(metrics2)).toBe(baseline);
  } finally {
    await server.close();
  }
});

test('TTL 到期：挂起工具回合被取消、超时指标 +1、槽位可接新回合', async () => {
  const { server } = await startServer(400);
  const session = 'sess-ttl-expire';
  const headers = { 'x-agy-session': session };
  try {
    // CALL_TOOL_THEN_ABORT：夹具发起 get_left 后保持挂起，等客户端续接或取消。
    // TTL=400ms 到期 → cancelAllPending（夹具收到 -32800）→ cancelPrompt → prompt 收敛。
    const r1 = await chat(server.port, {
      model: 'gemini-4-carbon-medium',
      messages: [{ role: 'user', content: 'CALL_TOOL_THEN_ABORT' }],
      tools: TOOLS,
    }, headers);
    expect(r1.status).toBe(200);
    expect(r1.json.choices[0].finish_reason).toBe('tool_calls');
    expect((r1.json.choices[0].message.tool_calls as Array<{ function: { name: string } }>)[0].function.name).toBe('get_left');

    // 等 TTL 触发并让夹具的 cancelled 收敛落定。
    await new Promise((r) => setTimeout(r, 1_500));

    const metrics = await (await fetch(`http://127.0.0.1:${server.port}/internal/metrics`)).json();
    expect(mcpTimeoutTotal(metrics)).toBeGreaterThanOrEqual(1);

    // 槽位可接新回合：同会话的新输入（挂起已清空，warm 增量）正常完成。
    const r2 = await chat(server.port, {
      model: 'gemini-4-carbon-medium',
      messages: [{ role: 'user', content: 'SIMULATE_USAGE_UPDATE' }],
      tools: TOOLS,
    }, headers);
    expect(r2.status).toBe(200);
    expect(String(r2.json.choices[0].message.content)).toContain('usage-notified');
  } finally {
    await server.close();
  }
});
