import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Ajv2020 } from 'ajv/dist/2020.js';
import type { FormatsPlugin } from 'ajv-formats';
import * as formatsModule from 'ajv-formats';
import { describe, expect, it } from 'vitest';

/**
 * ajv-formats 是 CJS 出口：运行时 module.exports 即插件函数，
 * TS 7 的 NodeNext 把 default 槽位类型解析为模块命名空间，
 * 因此这里按真实运行时形态收敛为 FormatsPlugin（可调用）。
 */
const addFormats = formatsModule.default as unknown as FormatsPlugin;

/**
 * JSON Schema 双消费基础校验（add-contracts-neutral-artifacts design.md D6、tasks 2.3）。
 *
 * 用 ajv draft 2020-12 编译提交的全部 schema；注册 ajv-formats 全部 formats，
 * 否则 z.iso.datetime 生成的 format: date-time 会被 ajv 默认忽略，
 * 造成假的「双消费不一致」或漏检。
 *
 * 同时断言全部 $ref 都能在同一文档内以 JSON Pointer 解析，
 * 即不存在依赖外部文件的引用（工件自包含，非 TS 消费方零配置可用）。
 *
 * 黄金向量（fixtures/）的 ajv 循环校验由 tasks 3.3 扩展本文件，此处不做。
 */

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const schemasDir = join(packageRoot, 'schemas');

const schemaFiles = readdirSync(schemasDir)
  .filter((name) => name.endsWith('.schema.json'))
  .sort();

function makeAjv(): Ajv2020 {
  const ajv = new Ajv2020({ strict: true });
  addFormats(ajv);
  return ajv;
}

/** 递归收集文档内全部 $ref 值。 */
function collectRefs(node: unknown, refs: string[] = []): string[] {
  if (Array.isArray(node)) {
    for (const item of node) {
      collectRefs(item, refs);
    }
    return refs;
  }
  if (node !== null && typeof node === 'object') {
    for (const [key, value] of Object.entries(node)) {
      if (key === '$ref' && typeof value === 'string') {
        refs.push(value);
        continue;
      }
      collectRefs(value, refs);
    }
  }
  return refs;
}

/** RFC 6901 JSON Pointer 解析；~0/~1 转义按规范还原。失败返回 undefined。 */
function resolveJsonPointer(document: unknown, pointer: string): unknown {
  if (!pointer.startsWith('#/')) {
    return undefined;
  }
  let current: unknown = document;
  for (const rawToken of pointer.slice(2).split('/')) {
    const token = rawToken.replaceAll('~1', '/').replaceAll('~0', '~');
    if (Array.isArray(current)) {
      const index = Number(token);
      if (!Number.isInteger(index) || index < 0 || index >= current.length) {
        return undefined;
      }
      current = current[index];
    } else if (current !== null && typeof current === 'object') {
      if (!(token in current)) {
        return undefined;
      }
      current = (current as Record<string, unknown>)[token];
    } else {
      return undefined;
    }
  }
  return current;
}

describe('schema cross-validation（design.md D6）', () => {
  it('schemas/ 目录提交恰好 6 个 JSON Schema 文件', () => {
    expect(schemaFiles).toEqual([
      'channel1-ledger-event.schema.json',
      'channel2-ledger-event.schema.json',
      'error-code-entry.schema.json',
      'identity-state.schema.json',
      'metric-definition.schema.json',
      'session-key-components.schema.json',
    ]);
  });

  for (const fileName of schemaFiles) {
    it(`${fileName} 在 ajv draft 2020-12 下编译无错误`, () => {
      const schema = JSON.parse(readFileSync(join(schemasDir, fileName), 'utf8')) as object;
      let validate: ReturnType<Ajv2020['compile']> | undefined;
      expect(() => {
        validate = makeAjv().compile(schema);
      }).not.toThrow();
      expect(typeof validate).toBe('function');
    });

    it(`${fileName} 不含需要外部文件解析的 $ref`, () => {
      const schema = JSON.parse(readFileSync(join(schemasDir, fileName), 'utf8')) as object;
      const refs = collectRefs(schema);
      for (const ref of refs) {
        expect(
          resolveJsonPointer(schema, ref),
          `${fileName} 的 $ref "${ref}" 不是可解析的文档内 JSON Pointer`,
        ).toBeDefined();
      }
      expect(refs.length).toBeGreaterThanOrEqual(0);
    });
  }
});
