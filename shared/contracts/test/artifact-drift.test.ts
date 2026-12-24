import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { buildArtifacts } from '../scripts/generate-artifacts.js';

/**
 * 工件漂移守护（add-contracts-neutral-artifacts design.md D3）。
 *
 * 生成器纯函数在内存中重新生成全部工件，与提交到磁盘的 schemas/ 与 data/
 * 文件逐字节比对。任何一处源码（Zod schema 或目录常量）与提交工件失步，
 * 对应文件名与首个差异字节位置会在断言信息中直接给出。
 * 不依赖 dist，不修改工作区。
 */

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

/** 找出第一个差异字节的位置，便于定位失步内容。 */
function firstDiffOffset(a: Buffer, b: Buffer): number {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    if (a[i] !== b[i]) {
      return i;
    }
  }
  return a.length === b.length ? -1 : len;
}

const expectedArtifacts = buildArtifacts();
const expectedPaths = Object.keys(expectedArtifacts).sort();

describe('artifact drift（design.md D3）', () => {
  it('磁盘上的 schemas/ 与 data/ 文件集合与生成器声明完全一致', () => {
    const onDisk: string[] = [];
    for (const dir of ['schemas', 'data']) {
      const entries = readdirSync(join(packageRoot, dir));
      for (const entry of entries) {
        if (statSync(join(packageRoot, dir, entry)).isFile()) {
          onDisk.push(`${dir}/${entry}`);
        }
      }
    }
    expect(onDisk.sort()).toEqual(expectedPaths);
  });

  for (const relativePath of expectedPaths) {
    it(`${relativePath} 与重新生成的内容逐字节一致`, () => {
      const expected = Buffer.from(expectedArtifacts[relativePath] as string, 'utf8');
      const actual = readFileSync(join(packageRoot, relativePath));
      const offset = firstDiffOffset(expected, actual);
      expect(
        offset,
        `${relativePath} 与生成器输出失步：首个差异字节位于 offset ${offset}` +
          `（磁盘 ${actual.length} 字节，期望 ${expected.length} 字节）。` +
          '请运行 `npm run gen:artifacts` 重新生成。',
      ).toBe(-1);
      expect(actual.equals(expected)).toBe(true);
    });
  }
});
