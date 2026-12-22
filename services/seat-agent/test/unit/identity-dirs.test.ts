// Task 7 Step 1（tasks.md 3.1）：身份目录分配失败测试。
// 简报断言清单：a) 合法 id 建出 root/gemini/app-data 三目录且 mode 0700；
// b) `../escape`、`a/b`、`/abs`、空串 → throw 且未创建任何目录；
// c) 重复分配同 id → 返回已存在目录（幂等）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { allocateIdentityDir } from '../../src/identity-dirs.ts';

function makeTempRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'seat-agent-id-'));
}

describe('allocateIdentityDir', () => {
  test('a) 合法 id 建出 root/gemini/app-data 三目录且 mode 0700', () => {
    const root = makeTempRoot();
    const dir = allocateIdentityDir(root, 'agy-01');

    expect(dir).toEqual({
      identityId: 'agy-01',
      root: path.join(root, 'agy-01'),
      geminiDir: path.join(root, 'agy-01', 'gemini'),
      appDataDir: path.join(root, 'agy-01', 'app-data'),
    });
    for (const p of [dir.root, dir.geminiDir, dir.appDataDir]) {
      expect(fs.statSync(p).isDirectory(), `${p} 应为目录`).toBe(true);
      // 目录权限精确 0700（简报要求 mode 0700，不是仅「包含写权限」）。
      expect(fs.statSync(p).mode & 0o777, `${p} 权限应为 0700`).toBe(0o700);
    }
  });

  test('b) 路径逃逸 id 一律 throw 且未创建任何目录', () => {
    const root = makeTempRoot();
    for (const bad of ['../escape', 'a/b', '/abs', '']) {
      expect(() => allocateIdentityDir(root, bad), `id=${JSON.stringify(bad)} 应 throw`).toThrow();
    }
    // 非法 id 不得在 root 下留下任何目录（含逃逸目标 ../../ 处也不得创建）。
    expect(fs.readdirSync(root)).toEqual([]);
  });

  test('c) 重复分配同 id 幂等：返回已存在目录且不报错', () => {
    const root = makeTempRoot();
    const first = allocateIdentityDir(root, 'agy-01');
    // 幂等前提先行验证：首次分配后人为确认目录树已存在。
    expect(fs.existsSync(first.geminiDir)).toBe(true);
    const second = allocateIdentityDir(root, 'agy-01');
    expect(second).toEqual(first);
    // root 下仍只有一个身份目录，没有重复创建的副本。
    expect(fs.readdirSync(root)).toEqual(['agy-01']);
  });

  test('d) 身份 id 白名单：大写与非法字符被拒（正则契约钉住）', () => {
    const root = makeTempRoot();
    for (const bad of ['Upper', 'spa ce', 'id!']) {
      expect(() => allocateIdentityDir(root, bad), `id=${JSON.stringify(bad)} 应 throw`).toThrow();
    }
    expect(() => allocateIdentityDir(root, 'a'.repeat(65))).toThrow();
    // 边界内合法：64 字符上限、点/下划线/连字符开头之后的组合。
    expect(() => allocateIdentityDir(root, 'a'.repeat(64))).not.toThrow();
    expect(() => allocateIdentityDir(root, 'x._-9')).not.toThrow();
  });
});
