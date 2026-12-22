// Task 8 Step 1（tasks.md 3.2）：版本固定与 SHA-256 启动校验测试。
// 简报断言清单逐字落地：
// a) 对 fake-agy.mjs writeReceipt → 收据 sha256 与 node:crypto 独立重算一致；
// b) 正确收据 + 同文件 → ok:true；
// c) 复制 fake-agy 后追加一行（内容不同）+ 原收据 → reason:'receipt-mismatch'；
// d) expectedSha256 显式传错值 → reason:'expected-mismatch'；
// e) 收据文件损坏 JSON → reason:'receipt-unreadable'。
// 简报澄清 2 的取舍：f) 探测 --version 失败时 version=null 且 sha256 照常写入；
// 失败闭合补充：g) 收据文件缺失同样按 receipt-unreadable 处理。
// 修复轮 1（Important 2，先比对后执行）：c/d/e 补 version 断言，h) 钉住
// 「比对失败不执行被拦产物」——失败结果的 version 只取收据自报值。
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { verifyAgyBinary, writeReceipt } from '../../src/version-pin.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVICES_ROOT = path.join(HERE, '..', '..', '..');
const FAKE_AGY = path.join(SERVICES_ROOT, 'agy-shell', 'fixtures', 'fake-agy.mjs');

function makeTempRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'seat-agent-version-pin-'));
}

/** 用 node:crypto 独立重算文件 sha256（与被测实现不共享代码路径，作为真值）。 */
function sha256Of(filePath: string): string {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

describe('writeReceipt', () => {
  test('a) 收据 sha256 与独立重算一致，version 探测为 fake-agy 0.0.0-test', async () => {
    const root = makeTempRoot();
    const receiptPath = path.join(root, 'receipt.json');

    const receipt = await writeReceipt(FAKE_AGY, receiptPath);

    expect(receipt.sha256).toBe(sha256Of(FAKE_AGY));
    expect(receipt.version).toBe('fake-agy 0.0.0-test');
    expect(typeof receipt.installed_at).toBe('string');
    expect(Number.isNaN(Date.parse(receipt.installed_at))).toBe(false);
    // 落盘内容与返回值一致（收据是 JSON 文件，可独立解析）。
    const onDisk = JSON.parse(fs.readFileSync(receiptPath, 'utf8')) as {
      version: string | null;
      sha256: string;
      installed_at: string;
    };
    expect(onDisk).toEqual(receipt);
  });

  test('f) 探测 --version 失败：version=null 且 sha256 照常写入（简报澄清 2 取舍）', async () => {
    const root = makeTempRoot();
    // 可执行但 --version 以非零退出的夹具：探测必失败。
    const dumb = path.join(root, 'dumb-agy.mjs');
    fs.writeFileSync(dumb, '#!/usr/bin/env node\nprocess.exit(3);\n');
    fs.chmodSync(dumb, 0o755);

    const receipt = await writeReceipt(dumb, path.join(root, 'receipt.json'));

    expect(receipt.version).toBeNull();
    expect(receipt.sha256).toBe(sha256Of(dumb));
  });
});

describe('verifyAgyBinary', () => {
  test('b) 正确收据 + 同文件 → ok:true 且携带探测到的 version', async () => {
    const root = makeTempRoot();
    const receiptPath = path.join(root, 'receipt.json');
    await writeReceipt(FAKE_AGY, receiptPath);

    const result = await verifyAgyBinary({ binaryPath: FAKE_AGY, receiptPath });

    expect(result.ok).toBe(true);
    expect(result.actualSha256).toBe(sha256Of(FAKE_AGY));
    expect(result.version).toBe('fake-agy 0.0.0-test');
    expect(result.reason).toBeUndefined();
  });

  test('c) 复制 fake-agy 后追加一行 + 原收据 → receipt-mismatch', async () => {
    const root = makeTempRoot();
    const receiptPath = path.join(root, 'receipt.json');
    await writeReceipt(FAKE_AGY, receiptPath);
    const tampered = path.join(root, 'tampered-agy.mjs');
    fs.copyFileSync(FAKE_AGY, tampered);
    fs.appendFileSync(tampered, '// tampered\n');

    const result = await verifyAgyBinary({ binaryPath: tampered, receiptPath });

    expect(result.ok).toBe(false);
    expect(result.reason).toBe('receipt-mismatch');
    // actualSha256 反映磁盘上被篡改文件的真实摘要，与收据记录的原摘要可区分。
    expect(result.actualSha256).toBe(sha256Of(tampered));
    expect(result.actualSha256).not.toBe(sha256Of(FAKE_AGY));
    // 修复轮 1：失败结果的 version 是收据自报值，不探测磁盘文件。
    expect(result.version).toBe('fake-agy 0.0.0-test');
  });

  test('d) expectedSha256 显式传错值 → expected-mismatch（有无收据两种形态）', async () => {
    const wrong = '0'.repeat(64);

    const bare = await verifyAgyBinary({ binaryPath: FAKE_AGY, expectedSha256: wrong });
    expect(bare.ok).toBe(false);
    expect(bare.reason).toBe('expected-mismatch');
    expect(bare.expectedSha256).toBe(wrong);
    // 修复轮 1：无收据的失败结果没有 version 来源，且不得为取版本而执行被拦产物
    // （FAKE_AGY 自报 'fake-agy 0.0.0-test'，若探测了就会非 undefined）。
    expect(bare.version).toBeUndefined();

    // 收据正确但 expected 传错：expected-mismatch（收据通过后仍被显式钉住值拦下）。
    const root = makeTempRoot();
    const receiptPath = path.join(root, 'receipt.json');
    await writeReceipt(FAKE_AGY, receiptPath);
    const withReceipt = await verifyAgyBinary({ binaryPath: FAKE_AGY, expectedSha256: wrong, receiptPath });
    expect(withReceipt.ok).toBe(false);
    expect(withReceipt.reason).toBe('expected-mismatch');
    // 失败 version 取收据自报值。
    expect(withReceipt.version).toBe('fake-agy 0.0.0-test');
  });

  test('e) 收据文件损坏 JSON → receipt-unreadable', async () => {
    const root = makeTempRoot();
    const receiptPath = path.join(root, 'receipt.json');
    fs.writeFileSync(receiptPath, '{not-json');

    const result = await verifyAgyBinary({ binaryPath: FAKE_AGY, receiptPath });

    expect(result.ok).toBe(false);
    expect(result.reason).toBe('receipt-unreadable');
    // 收据不可读即无 version 来源，也不得探测磁盘文件自报版本。
    expect(result.version).toBeUndefined();
  });

  test('g) 收据文件缺失同样 receipt-unreadable（失败闭合）；正确 expectedSha256 → ok:true', async () => {
    const root = makeTempRoot();
    const missing = path.join(root, 'missing.json');

    const absent = await verifyAgyBinary({ binaryPath: FAKE_AGY, receiptPath: missing });
    expect(absent.ok).toBe(false);
    expect(absent.reason).toBe('receipt-unreadable');

    // 无收据、仅显式 expected：摘要一致即放行（healthy 版本可正常启动的前提）。
    const pinned = await verifyAgyBinary({ binaryPath: FAKE_AGY, expectedSha256: sha256Of(FAKE_AGY) });
    expect(pinned.ok).toBe(true);
  });

  test('h) 修复轮 1：比对失败不执行被拦产物（失败 version 只取收据自报值）', async () => {
    const root = makeTempRoot();
    const original = path.join(root, 'original-agy.mjs');
    fs.copyFileSync(FAKE_AGY, original);
    const receiptPath = path.join(root, 'receipt.json');
    await writeReceipt(original, receiptPath);

    // 篡改件自报一个截然不同的版本：若实现错误地先探测后比对，
    // result.version 会变成 TAMPERED-SELF-REPORT 而不是收据值。
    const tampered = path.join(root, 'tampered-agy.mjs');
    fs.writeFileSync(tampered, '#!/usr/bin/env node\nconsole.log("TAMPERED-SELF-REPORT");\n');
    fs.chmodSync(tampered, 0o755);

    const result = await verifyAgyBinary({ binaryPath: tampered, receiptPath });

    expect(result.ok).toBe(false);
    expect(result.reason).toBe('receipt-mismatch');
    expect(result.version).toBe('fake-agy 0.0.0-test');
    expect(result.version).not.toBe('TAMPERED-SELF-REPORT');
  });
});
