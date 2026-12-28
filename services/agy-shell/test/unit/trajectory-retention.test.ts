// harden-agy-runtime #24：轨迹会话文件保留清理。
// 单测覆盖过期/未过期/附属文件/符号链接/dry-run/安全门（无 AGY_STATE_DIR 不清理）；
// 服务级断言启动清扫生效与 ENABLED=false 不调度；配置解析覆盖新环境变量。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, expect, test } from 'vitest';
import { cleanupExpiredTrajectoryFiles } from '../../src/vendor/trajectory-retention.ts';
import { resolveConversationsDir, resolveAgyConversationDbPath } from '../../src/vendor/trajectory-db.ts';
import { loadProductionConfig, ConfigError } from '../../src/config.ts';
import { loadShellConfig } from '../../src/shell-config.ts';
import { startShellServer } from '../../src/server.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(HERE, '..', '..', 'fixtures', 'fake-agy.mjs');

const envBackup: Record<string, string | undefined> = {};
const tmpDirs: string[] = [];

afterAll(() => {
  for (const [key, value] of Object.entries(envBackup)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function snapshotEnv(): void {
  for (const key of ['AGY_STATE_DIR', 'AGY_BIN', 'AGY_SHELL_IDENTITY_ID', 'AGY_SHELL_IDENTITY_ROOT', 'AGY_SHELL_PORT', 'AGY_SHELL_TRAJECTORY_CLEANUP_ENABLED']) {
    envBackup[key] ??= process.env[key];
  }
}

/** 建临时状态目录并写入 AGY_STATE_DIR；返回身份根（state 目录的父目录）。 */
function makeStateDir(): string {
  snapshotEnv();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-retention-'));
  tmpDirs.push(dir);
  process.env.AGY_STATE_DIR = path.join(dir, 'state');
  fs.mkdirSync(path.join(process.env.AGY_STATE_DIR, 'conversations'), { recursive: true });
  return dir;
}

function conversationsDir(): string {
  return path.join(process.env.AGY_STATE_DIR!, 'conversations');
}

function ageFile(filePath: string, daysAgo: number): void {
  const at = new Date(Date.now() - daysAgo * 86_400_000);
  fs.utimesSync(filePath, at, at);
}

test('resolveConversationsDir 与 resolveAgyConversationDbPath 同源', () => {
  makeStateDir();
  const dir = resolveConversationsDir();
  expect(resolveAgyConversationDbPath('sess-1')).toBe(path.join(dir, 'sess-1.db'));
  expect(dir.endsWith('conversations')).toBe(true);
});

test('只删过期 .db/.db-wal/.db-shm，未过期、非匹配后缀、目录与符号链接保留', () => {
  const root = makeStateDir();
  const conversations = conversationsDir();
  const oldDb = path.join(conversations, 'old.db');
  const oldWal = path.join(conversations, 'old.db-wal');
  const oldShm = path.join(conversations, 'old.db-shm');
  const freshDb = path.join(conversations, 'fresh.db');
  const oldTxt = path.join(conversations, 'old.txt');
  const oldDirAsDb = path.join(conversations, 'stale.db'); // 同名目录：不删
  const outside = path.join(root, 'outside-target.txt');
  fs.writeFileSync(outside, 'target');
  const symlinkDb = path.join(conversations, 'evil.db');
  fs.symlinkSync(outside, symlinkDb);
  for (const f of [oldDb, oldWal, oldShm, freshDb, oldTxt]) fs.writeFileSync(f, 'x'.repeat(100));
  fs.mkdirSync(oldDirAsDb);
  fs.writeFileSync(path.join(oldDirAsDb, 'inner.db'), 'x');
  ageFile(oldDb, 20);
  ageFile(oldWal, 20);
  ageFile(oldShm, 20);
  ageFile(oldTxt, 20);
  ageFile(symlinkDb, 20);

  const result = cleanupExpiredTrajectoryFiles({ retentionDays: 14 });
  expect(result.matchedFiles).toBe(3);
  expect(result.deletedFiles).toBe(3);
  expect(result.deletedBytes).toBe(300);
  expect(fs.existsSync(oldDb)).toBe(false);
  expect(fs.existsSync(oldWal)).toBe(false);
  expect(fs.existsSync(oldShm)).toBe(false);
  expect(fs.existsSync(freshDb)).toBe(true);
  expect(fs.existsSync(oldTxt)).toBe(true);
  expect(fs.existsSync(oldDirAsDb)).toBe(true);
  // 符号链接不跟随也不删除：链接本身与目标文件都还在。
  expect(fs.existsSync(symlinkDb)).toBe(true);
  expect(fs.existsSync(outside)).toBe(true);
  expect(result.dir).toBe(conversations);
});

test('dry-run 只统计不删除；retentionDays 非正不清理', () => {
  makeStateDir();
  const oldDb = path.join(conversationsDir(), 'old.db');
  fs.writeFileSync(oldDb, 'x'.repeat(50));
  ageFile(oldDb, 30);

  const dry = cleanupExpiredTrajectoryFiles({ retentionDays: 14, dryRun: true });
  expect(dry.matchedFiles).toBe(1);
  expect(dry.deletedFiles).toBe(0);
  expect(fs.existsSync(oldDb)).toBe(true);

  const zero = cleanupExpiredTrajectoryFiles({ retentionDays: 0 });
  expect(zero.deletedFiles).toBe(0);
  expect(zero.matchedFiles).toBe(0);
  expect(fs.existsSync(oldDb)).toBe(true);
});

test('目录缺失返回 0 且不创建目录；无显式 AGY_STATE_DIR 时安全门跳过清理', () => {
  makeStateDir();
  process.env.AGY_STATE_DIR = path.join(tmpDirs[tmpDirs.length - 1]!, 'missing-state');
  const missing = cleanupExpiredTrajectoryFiles({ retentionDays: 14 });
  expect(missing.deletedFiles).toBe(0);
  expect(missing.matchedFiles).toBe(0);
  expect(fs.existsSync(missing.dir!)).toBe(false);

  // 安全门：清掉覆盖后（模拟生产 Pod 无 AGY_STATE_DIR 的形态）一律跳过，不动 HOME 缺省路径。
  delete process.env.AGY_STATE_DIR;
  const gated = cleanupExpiredTrajectoryFiles({ retentionDays: 14 });
  expect(gated.dir).toBeNull();
  expect(gated.deletedFiles).toBe(0);
  expect(gated.matchedFiles).toBe(0);
});

const CATALOG = [{ modelId: 'gemini-4-carbon-medium', name: 'Gemini 4 Carbon (Medium)' }];

/** 在给定身份根上装配并启动服务（AGY_STATE_DIR 已由 makeStateDir 指到其 state 目录）。 */
async function startServerOnDir(dir: string, envOverrides: Record<string, string> = {}) {
  snapshotEnv();
  fs.writeFileSync(path.join(dir, 'catalog.json'), JSON.stringify(CATALOG));
  process.env.AGY_BIN = FIXTURE;
  process.env.AGY_SHELL_IDENTITY_ID = 'it-retention';
  process.env.AGY_SHELL_IDENTITY_ROOT = dir;
  process.env.AGY_SHELL_PORT = '0';
  for (const [key, value] of Object.entries(envOverrides)) process.env[key] = value;
  const cfg = loadShellConfig();
  cfg.agy.workingDirectory = dir;
  const server = await startShellServer(cfg);
  return { server, dir };
}

test('服务启动清扫：启动即删除过期会话库；ENABLED=false 不调度', async () => {
  // enabled（缺省）：启动同步清扫把预置的过期库删掉。
  const root = makeStateDir();
  const staleDb = path.join(conversationsDir(), 'stale.db');
  fs.writeFileSync(staleDb, 'x');
  ageFile(staleDb, 30);
  const { server } = await startServerOnDir(root);
  try {
    expect(fs.existsSync(staleDb)).toBe(false);
  } finally {
    await server.close();
  }

  // disabled：过期文件保留（不调度任何清理）。
  const root2 = makeStateDir();
  const keptDb = path.join(conversationsDir(), 'kept.db');
  fs.writeFileSync(keptDb, 'x');
  ageFile(keptDb, 30);
  const second = await startServerOnDir(root2, { AGY_SHELL_TRAJECTORY_CLEANUP_ENABLED: 'false' });
  try {
    await new Promise((r) => setTimeout(r, 120));
    expect(fs.existsSync(keptDb)).toBe(true);
  } finally {
    await second.server.close();
  }
});

test('配置解析：TTL/保留期/开关的缺省、显式值与非法值', () => {
  const identityEnv = { AGY_SHELL_IDENTITY_ID: 'it-cfg', AGY_SHELL_IDENTITY_ROOT: '/tmp/it-cfg' };
  // 缺省。
  const base = loadProductionConfig({ ...identityEnv });
  expect(base.toolPendingTtlMs).toBe(600_000);
  expect(base.trajectoryRetentionDays).toBe(14);
  expect(base.trajectoryCleanupEnabled).toBe(true);
  expect(base.trajectoryCleanupDryRun).toBe(false);
  // 显式值与布尔形态。
  const explicit = loadProductionConfig({
    ...identityEnv,
    AGY_SHELL_TOOL_PENDING_TTL_MS: '5000',
    AGY_SHELL_TRAJECTORY_RETENTION_DAYS: '7',
    AGY_SHELL_TRAJECTORY_CLEANUP_ENABLED: '0',
    AGY_SHELL_TRAJECTORY_CLEANUP_DRY_RUN: 'true',
  });
  expect(explicit.toolPendingTtlMs).toBe(5000);
  expect(explicit.trajectoryRetentionDays).toBe(7);
  expect(explicit.trajectoryCleanupEnabled).toBe(false);
  expect(explicit.trajectoryCleanupDryRun).toBe(true);
  // 非法值：只报字段名，不报值。
  for (const [env, key] of [
    [{ AGY_SHELL_TOOL_PENDING_TTL_MS: '0' }, 'AGY_SHELL_TOOL_PENDING_TTL_MS'],
    [{ AGY_SHELL_TRAJECTORY_RETENTION_DAYS: '-1' }, 'AGY_SHELL_TRAJECTORY_RETENTION_DAYS'],
    [{ AGY_SHELL_TRAJECTORY_CLEANUP_ENABLED: 'maybe' }, 'AGY_SHELL_TRAJECTORY_CLEANUP_ENABLED'],
  ] as Array<[Record<string, string>, string]>) {
    let message = '';
    try {
      loadProductionConfig({ ...identityEnv, ...env });
    } catch (err) {
      if (!(err instanceof ConfigError)) throw err;
      message = err.message;
    }
    expect(message).toContain(key);
    expect(message).not.toContain('maybe');
  }
});
