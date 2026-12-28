// Task 8 Step 3 的单测面：spawn 前守卫（shell-process.ts 接入 version-pin）。
// a) sanitizeShellEnv 剔除 AGY_STATE_DIR、其余键原样保留且不改入参（ledger 提醒落地：
//    生产 env 组装必须先过本函数，防身份目录隔离被静默绕过）。
// b) verify 失败 → spawnShellProcess 直接 throw ShaMismatchError 且不 spawn：
//    entryPath 指向只睡不写的假入口，若实现错误地先 spawn，会以就绪超时失败而非
//    校验错误；sha_mismatch 失败计数恰 +1（Task 9 起读数走 metrics 快照面）。
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { sanitizeShellEnv, spawnShellProcess } from '../../src/shell-process.ts';
import { metrics } from '../../src/metrics.ts';
import { ShaMismatchError, writeReceipt } from '../../src/version-pin.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVICES_ROOT = path.join(HERE, '..', '..', '..');
const FAKE_AGY = path.join(SERVICES_ROOT, 'agy-shell', 'fixtures', 'fake-agy.mjs');

function makeTempRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'seat-agent-spawn-guard-'));
}

function sha256Of(filePath: string): string {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

/** 读 metrics 快照面里 sha_mismatch 启动失败计数（Task 9 迁移后的读数口）。 */
function readStartFailures(): number {
  return (
    metrics.snapshot().find((m) => m.name === 'jupiter_agy_process_start_failures_total' && m.labels['reason'] === 'sha_mismatch')?.value ?? 0
  );
}

describe('sanitizeShellEnv', () => {
  test('a) 剔除 AGY_STATE_DIR，其余键原样保留，不改入参', () => {
    const input: NodeJS.ProcessEnv = {
      AGY_STATE_DIR: '/somewhere/state',
      AGY_BIN: '/bin/agy',
      AGY_SHELL_READY_FILE: '/tmp/ready.json',
      PATH: '/usr/bin',
    };

    const cleaned = sanitizeShellEnv(input);

    expect(cleaned).toEqual({ AGY_BIN: '/bin/agy', AGY_SHELL_READY_FILE: '/tmp/ready.json', PATH: '/usr/bin' });
    // 入参不被改动（组装方可以继续持有原始环境做别的用途）。
    expect(input.AGY_STATE_DIR).toBe('/somewhere/state');
  });

  test('a2) LEDGER_* 整体透传到 agy-shell 子进程环境（complete-ledger-pipeline tasks 2.5）', () => {
    // seat-agent 清单注入的台账上报三键必须原样到达 agy-shell：整体透传语义下
    // 不剔除、不改写；该断言锁定「未来加白名单时不得误剔 LEDGER_*」。
    const input: NodeJS.ProcessEnv = {
      LEDGER_URL: 'http://seat-ledger:3100',
      LEDGER_WRITER_TOKEN: 'ledger-writer-token',
      LEDGER_ENABLED: 'true',
      AGY_STATE_DIR: '/somewhere/state',
    };

    const cleaned = sanitizeShellEnv(input);

    expect(cleaned.LEDGER_URL).toBe('http://seat-ledger:3100');
    expect(cleaned.LEDGER_WRITER_TOKEN).toBe('ledger-writer-token');
    expect(cleaned.LEDGER_ENABLED).toBe('true');
    expect(Object.keys(cleaned)).not.toContain('AGY_STATE_DIR');
  });
});

describe('spawnShellProcess 的 verify 接入', () => {
  test('b) 错误收据：throw ShaMismatchError（reason=receipt-mismatch）且不 spawn，计数 +1', async () => {
    const root = makeTempRoot();
    const receiptPath = path.join(root, 'receipt.json');
    await writeReceipt(FAKE_AGY, receiptPath);
    const tampered = path.join(root, 'tampered-agy.mjs');
    fs.copyFileSync(FAKE_AGY, tampered);
    fs.appendFileSync(tampered, '// tampered\n');
    // 只睡不写的假入口：实现若错误地先 spawn，将以就绪超时失败，被 instanceof 断言拦下。
    const sleeper = path.join(root, 'sleep-forever.mjs');
    fs.writeFileSync(sleeper, 'setTimeout(() => {}, 1 << 30);\n');

    const before = readStartFailures();
    const err: unknown = await spawnShellProcess({
      entryPath: sleeper,
      env: { AGY_SHELL_READY_FILE: path.join(root, 'never.json') },
      readyTimeoutMs: 5_000,
      verify: { mode: 'required', binaryPath: tampered, receiptPath },
    }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ShaMismatchError);
    const mismatch = err as ShaMismatchError;
    expect(mismatch.result.reason).toBe('receipt-mismatch');
    expect(mismatch.result.actualSha256).toBe(sha256Of(tampered));
    expect(readStartFailures()).toBe(before + 1);
  });
});
