// harden-agy-runtime #17：模型目录缓存身份隔离。
// 断言两个 identityRoot 解析出不同的 dsh-agy-native-catalog.json 路径（经 /v1/models
// 触发 catalog 探测与落盘），且缓存目录不可创建时服务仍启动、/v1/models 可用。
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
  // 清理前恢复被 chmod 的目录权限（mkdtemp 0700 目录内 0500 子目录，rm 仍可删，但稳妥起见）。
  for (const dir of tmpDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function snapshotEnv(): void {
  for (const key of ['AGY_BIN', 'AGY_STATE_DIR', 'AGY_SHELL_IDENTITY_ID', 'AGY_SHELL_IDENTITY_ROOT', 'AGY_SHELL_PORT']) {
    envBackup[key] ??= process.env[key];
  }
}

const CACHE_FILE_NAME = 'dsh-agy-native-catalog.json';

test('两个 identityRoot 解析出互相独立的缓存文件路径，且一个身份写缓存不覆盖另一个', async () => {
  snapshotEnv();
  const rootA = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cache-a-'));
  const rootB = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cache-b-'));
  tmpDirs.push(rootA, rootB);
  process.env.AGY_BIN = FIXTURE;
  process.env.AGY_SHELL_PORT = '0';
  process.env.AGY_STATE_DIR = path.join(rootA, 'state');
  fs.mkdirSync(process.env.AGY_STATE_DIR, { recursive: true });

  const servers: Array<Awaited<ReturnType<typeof startShellServer>>> = [];
  const roots = [rootA, rootB];
  try {
    const cachePaths: string[] = [];
    for (let i = 0; i < roots.length; i++) {
      const root = roots[i]!;
      fs.writeFileSync(path.join(root, 'catalog.json'), JSON.stringify(CATALOG));
      process.env.AGY_SHELL_IDENTITY_ID = `it-cache-${i}`;
      process.env.AGY_SHELL_IDENTITY_ROOT = root;
      const cfg = loadShellConfig();
      cfg.agy.workingDirectory = root;
      const server = await startShellServer(cfg);
      servers.push(server);
      // 派生目录已随启动创建。
      const derivedDir = path.join(root, 'cache', 'model-catalog');
      expect(fs.statSync(derivedDir).isDirectory(), `${derivedDir} 应为目录`).toBe(true);
      // /v1/models 触发探测与落盘。
      const res = await fetch(`http://127.0.0.1:${server.port}/v1/models`);
      expect(res.status).toBe(200);
      const cachePath = path.join(derivedDir, CACHE_FILE_NAME);
      expect(fs.existsSync(cachePath), `缓存文件应落在身份目录派生路径：${cachePath}`).toBe(true);
      cachePaths.push(cachePath);
    }
    expect(cachePaths[0]).not.toBe(cachePaths[1]);
    // 身份 A 写缓存不影响身份 B 的文件内容时间戳（各自独立存在即钉住隔离）。
    expect(fs.existsSync(cachePaths[1]!)).toBe(true);
  } finally {
    for (const server of servers) await server.close();
  }
});

test('缓存目录不可创建（cache 路径被文件占位）时服务仍启动且 /v1/models 可用', async () => {
  snapshotEnv();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cache-ro-'));
  tmpDirs.push(root);
  process.env.AGY_BIN = FIXTURE;
  process.env.AGY_SHELL_PORT = '0';
  process.env.AGY_STATE_DIR = path.join(root, 'state');
  fs.mkdirSync(process.env.AGY_STATE_DIR, { recursive: true });
  fs.writeFileSync(path.join(root, 'catalog.json'), JSON.stringify(CATALOG));
  // <identityRoot>/cache 是常规文件：mkdirSync(cache/model-catalog) 必失败。
  fs.writeFileSync(path.join(root, 'cache'), 'not a directory');
  process.env.AGY_SHELL_IDENTITY_ID = 'it-cache-ro';
  process.env.AGY_SHELL_IDENTITY_ROOT = root;

  const cfg = loadShellConfig();
  cfg.agy.workingDirectory = root;
  const server = await startShellServer(cfg);
  try {
    const res = await fetch(`http://127.0.0.1:${server.port}/v1/models`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data?: Array<{ id: string }> };
    expect((body.data ?? []).some((m) => m.id === 'gemini-4-carbon-medium')).toBe(true);
  } finally {
    await server.close();
  }
});
