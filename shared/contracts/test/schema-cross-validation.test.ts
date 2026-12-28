import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Ajv2020 } from 'ajv/dist/2020.js';
import type { FormatsPlugin } from 'ajv-formats';
import * as formatsModule from 'ajv-formats';
import { z } from 'zod';
import { describe, expect, it } from 'vitest';

import {
  callerKeyComponentSchema,
  channel1LedgerEventSchema,
  channel2LedgerEventSchema,
  channel3LedgerEventSchema,
  credentialLifecycleEventSchema,
  identityKeyComponentSchema,
  identityStateSchema,
  ledgerIngestEnvelopeSchema,
  podKeyComponentSchema,
  sessionDigestSchema,
} from '../src/index.js';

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
 * 黄金向量（fixtures/）的 ajv 循环校验由 tasks 3.3 扩展本文件，
 * 见下方「黄金向量 schema 类双消费」describe；policy 类向量不进 ajv。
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
  it('schemas/ 目录提交恰好 10 个 JSON Schema 文件', () => {
    expect(schemaFiles).toEqual([
      'channel1-ledger-event.schema.json',
      'channel2-ledger-event.schema.json',
      'channel3-ledger-event.schema.json',
      'credential-lifecycle-event.schema.json',
      'error-code-entry.schema.json',
      'identity-state.schema.json',
      'ledger-ingest-envelope.schema.json',
      'ledger-ingest-item.schema.json',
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

/**
 * schema 类向量的 target → 校验器映射。
 *
 * Zod 侧一律用 src/ 正本；session-key-components 的组合 schema 定义在
 * scripts/generate-artifacts.ts，这里按同样方式从 src 分量组合，不改语义
 * （artifact-drift 测试保证提交的 JSON Schema 与该组合同步）。
 * 与 test/golden-vectors.test.ts 的映射保持一致；两文件不得引入第二套 target 名。
 */
const sessionKeyComponentsZod = z.object({
  callerId: callerKeyComponentSchema,
  identityId: identityKeyComponentSchema,
  podId: podKeyComponentSchema.optional(),
  sessionDigest: sessionDigestSchema,
});

const VECTOR_SCHEMA_TARGETS: Record<string, { schemaFile: string; zod: z.ZodType }> = {
  channel1LedgerEventSchema: {
    schemaFile: 'channel1-ledger-event.schema.json',
    zod: channel1LedgerEventSchema,
  },
  channel2LedgerEventSchema: {
    schemaFile: 'channel2-ledger-event.schema.json',
    zod: channel2LedgerEventSchema,
  },
  channel3LedgerEventSchema: {
    schemaFile: 'channel3-ledger-event.schema.json',
    zod: channel3LedgerEventSchema,
  },
  credentialLifecycleEventSchema: {
    schemaFile: 'credential-lifecycle-event.schema.json',
    zod: credentialLifecycleEventSchema,
  },
  identityStateEnum: { schemaFile: 'identity-state.schema.json', zod: identityStateSchema },
  sessionKeyComponentsSchema: {
    schemaFile: 'session-key-components.schema.json',
    zod: sessionKeyComponentsZod,
  },
  ledgerIngestEnvelopeSchema: {
    schemaFile: 'ledger-ingest-envelope.schema.json',
    zod: ledgerIngestEnvelopeSchema,
  },
};

interface GoldenVector {
  id: string;
  kind: 'schema' | 'policy';
  target: string;
  input: unknown;
  expected: 'accept' | 'reject';
}

const fixturesDir = join(packageRoot, 'fixtures');
const vectorsDir = join(fixturesDir, 'vectors');

const vectorManifest = JSON.parse(
  readFileSync(join(fixturesDir, 'manifest.json'), 'utf8'),
) as { vectors: { id: string; file: string; kind: string }[] };

/** 只加载 kind=schema 的向量；policy 类（错误码可用性、粘性键往返）不进 ajv。 */
const goldenSchemaVectors: GoldenVector[] = vectorManifest.vectors
  .filter((entry) => entry.kind === 'schema')
  .map((entry) => {
    const vector = JSON.parse(readFileSync(join(fixturesDir, entry.file), 'utf8')) as GoldenVector;
    expect(vector.id, `向量文件 ${entry.file} 的 id 与 manifest 不一致`).toBe(entry.id);
    return vector;
  });

/** 每个 target 只编译一次 ajv；实例带 ajv-formats 全 formats，与 makeAjv 同配置。 */
const ajvByTarget = new Map<string, ReturnType<Ajv2020['compile']>>(
  Object.entries(VECTOR_SCHEMA_TARGETS).map(([target, { schemaFile }]) => {
    const schema = JSON.parse(readFileSync(join(schemasDir, schemaFile), 'utf8')) as object;
    return [target, makeAjv().compile(schema)];
  }),
);

describe('黄金向量 schema 类双消费（tasks 3.3）', () => {
  it('manifest 的 schema 类向量非空，且 target 全部有两侧校验器', () => {
    expect(goldenSchemaVectors.length).toBeGreaterThan(0);
    for (const vector of goldenSchemaVectors) {
      expect(
        VECTOR_SCHEMA_TARGETS[vector.target],
        `未知 schema 类 target：${vector.target}`,
      ).toBeDefined();
      expect(ajvByTarget.get(vector.target), `target ${vector.target} 缺少 ajv 校验器`).toBeDefined();
    }
  });

  for (const vector of goldenSchemaVectors) {
    it(`${vector.id}：Zod 先判、ajv 后判，两侧一致且等于 expected（${vector.expected}）`, () => {
      const target = VECTOR_SCHEMA_TARGETS[vector.target];
      const validate = ajvByTarget.get(vector.target);
      expect(target).toBeDefined();
      expect(validate).toBeDefined();
      // 先跑 Zod 正本判定，再跑 ajv 工件判定，两侧必须完全一致。
      const zodAccepted = target.zod.safeParse(vector.input).success;
      const ajvAccepted = validate?.(vector.input) === true;
      expect(zodAccepted).toBe(vector.expected === 'accept');
      expect(ajvAccepted).toBe(vector.expected === 'accept');
      expect(zodAccepted).toBe(ajvAccepted);
    });
  }

  it('非法 ISO 时间向量在两侧均被拒', () => {
    const isoRejects = goldenSchemaVectors.filter(
      (v) => v.expected === 'reject' && v.id.includes('invalid-iso-time'),
    );
    expect(isoRejects.length).toBeGreaterThanOrEqual(2);
    for (const vector of isoRejects) {
      const target = VECTOR_SCHEMA_TARGETS[vector.target];
      expect(target.zod.safeParse(vector.input).success, `${vector.id} 的 Zod 侧必须拒绝`).toBe(false);
      expect(
        ajvByTarget.get(vector.target)?.(vector.input),
        `${vector.id} 的 ajv 侧必须拒绝`,
      ).toBe(false);
    }
  });

  it('本文件只消费 schema 类向量，policy 类不传 ajv', () => {
    expect(goldenSchemaVectors.every((v) => v.kind === 'schema')).toBe(true);
    expect(goldenSchemaVectors.length).toBeLessThan(vectorManifest.vectors.length);
  });
});
