// harden-agy-runtime #18：/healthz 熔断语义。
// ok = !frozen && now >= cooldownUntil；HTTP 恒 200；degraded_reason 区分
// channel_frozen / identity_cooldown；冷却到期后恢复 ok:true。breaker 快照与
// persisted:false 保留。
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

const envBackup: Record<string, string | undefined> = {};
const tmpDirs: string[] = [];

afterAll(() => {
  for (const [key, value] of Object.entries(envBackup)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

async function startServer(breakerOverrides: { cooldownMs?: number; rateLimitThreshold?: number } = {}) {
  for (const key of ['AGY_BIN', 'AGY_STATE_DIR', 'AGY_SHELL_IDENTITY_ID', 'AGY_SHELL_IDENTITY_ROOT', 'AGY_SHELL_PORT']) {
    envBackup[key] ??= process.env[key];
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-healthz-'));
  tmpDirs.push(dir);
  fs.writeFileSync(path.join(dir, 'catalog.json'), JSON.stringify(CATALOG));
  process.env.AGY_BIN = FIXTURE;
  process.env.AGY_STATE_DIR = path.join(dir, 'state');
  fs.mkdirSync(process.env.AGY_STATE_DIR, { recursive: true });
  process.env.AGY_SHELL_IDENTITY_ID = 'it-healthz';
  process.env.AGY_SHELL_IDENTITY_ROOT = dir;
  process.env.AGY_SHELL_PORT = '0';
  const cfg = loadShellConfig();
  cfg.agy.workingDirectory = dir;
  Object.assign(cfg.breaker, breakerOverrides);
  const server = await startShellServer(cfg);
  return { server, dir };
}

interface HealthBody {
  ok: boolean;
  status: string;
  degraded_reason?: string;
  breaker: { frozen: boolean; cooldownUntil: number };
  persisted: boolean;
}

async function healthz(port: number): Promise<{ httpStatus: number; body: HealthBody }> {
  const res = await fetch(`http://127.0.0.1:${port}/healthz`);
  return { httpStatus: res.status, body: (await res.json()) as HealthBody };
}

test('healthy：ok=true、status=ok、无 degraded_reason、快照与 persisted 保留', async () => {
  const { server } = await startServer();
  try {
    const { httpStatus, body } = await healthz(server.port);
    expect(httpStatus).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.status).toBe('ok');
    expect(body.degraded_reason).toBeUndefined();
    expect(body.breaker.frozen).toBe(false);
    expect(body.persisted).toBe(false);
  } finally {
    await server.close();
  }
});

test('channel frozen：ok=false、degraded_reason=channel_frozen、HTTP 仍 200', async () => {
  const { server } = await startServer();
  try {
    // TOS 类拒绝使 breaker 冻结（recordRejection 分类 tos_violation）。
    server.breaker.recordRejection('API error: TOS_VIOLATION (code 403): frozen for test');
    const { httpStatus, body } = await healthz(server.port);
    expect(httpStatus).toBe(200);
    expect(body.ok).toBe(false);
    expect(body.status).toBe('degraded');
    expect(body.degraded_reason).toBe('channel_frozen');
    expect(body.breaker.frozen).toBe(true);
  } finally {
    await server.close();
  }
});

test('identity cooldown：冷却未到期 ok=false（identity_cooldown），到期恢复 ok=true', async () => {
  const { server } = await startServer({ cooldownMs: 120, rateLimitThreshold: 2 });
  try {
    // 两次 429 类拒绝达到阈值 → 进入冷却（cooldownUntil = now + 120ms）。
    server.breaker.recordRejection('API error: RESOURCE_EXHAUSTED (code 429): quota');
    server.breaker.recordRejection('API error: RESOURCE_EXHAUSTED (code 429): quota');
    const tripped = await healthz(server.port);
    expect(tripped.httpStatus).toBe(200);
    expect(tripped.body.ok).toBe(false);
    expect(tripped.body.status).toBe('degraded');
    expect(tripped.body.degraded_reason).toBe('identity_cooldown');
    expect(tripped.body.breaker.cooldownUntil).toBeGreaterThan(Date.now() - 1_000);

    // 冷却到期 → ok 恢复 true、status 回 ok、无 degraded_reason。
    await new Promise((r) => setTimeout(r, 250));
    const recovered = await healthz(server.port);
    expect(recovered.httpStatus).toBe(200);
    expect(recovered.body.ok).toBe(true);
    expect(recovered.body.status).toBe('ok');
    expect(recovered.body.degraded_reason).toBeUndefined();
  } finally {
    await server.close();
  }
});
