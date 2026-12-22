// Task 7 Step 3：就绪文件单元测试（简报：ready 文件内容正确）。
// 钉住三件事：内容是 {pid, port}、权限 0600、同路径重写时旧文件被替换且权限仍 0600。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { writeReadyFile } from '../../src/ready-file.ts';

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agy-shell-ready-'));
}

describe('writeReadyFile', () => {
  test('内容为 {pid, port} 且权限 0600', () => {
    const file = path.join(makeTempDir(), 'ready.json');
    const payload = writeReadyFile(file, 4242, 8787);

    expect(payload).toEqual({ pid: 4242, port: 8787 });
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(parsed).toEqual({ pid: 4242, port: 8787 });
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  test('同路径重写替换旧文件：内容更新且权限回到 0600（防陈旧端口被父进程读到）', () => {
    const file = path.join(makeTempDir(), 'ready.json');
    fs.writeFileSync(file, '{"pid":1,"port":1}\n', { mode: 0o644 });

    writeReadyFile(file, 111, 2222);

    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ pid: 111, port: 2222 });
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });
});
