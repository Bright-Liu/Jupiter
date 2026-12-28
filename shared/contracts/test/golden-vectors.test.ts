import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { z } from 'zod';
import { describe, expect, it } from 'vitest';

import {
  LEDGER_ERROR_CLASS_VALUES,
  buildPodHeartbeatKey,
  buildStickyKey,
  callerKeyComponentSchema,
  channel1LedgerEventSchema,
  channel2LedgerEventSchema,
  channel3LedgerEventSchema,
  classifyLedgerErrorClass,
  credentialLifecycleEventSchema,
  errorCodeSchema,
  identityKeyComponentSchema,
  identityStateSchema,
  ledgerIngestEnvelopeSchema,
  parsePodHeartbeatKey,
  parseStickyKey,
  podKeyComponentSchema,
  sessionDigestSchema,
} from '../src/index.js';

/**
 * 黄金测试向量（add-contracts-neutral-artifacts design.md D5、tasks 3.2）。
 *
 * - `schema` 类向量喂 src/ 的 Zod 正本，判定必须与向量 expected 一致；
 *   同一批向量由 test/schema-cross-validation.test.ts 喂 ajv（双消费同判）。
 * - `policy` 类向量喂 errorCodeSchema（draft 拒、可用过、未登记拒）与
 *   buildStickyKey/parseStickyKey（往返与非法分量拒绝），并与
 *   data/error-codes.json 的 draft 标记交叉核对；policy 类不进 ajv，
 *   未来 Go 读 manifest + data/error-codes.json 复现同样判定。
 *
 * D5 明确排除、不得为本文件新增夹具的主题：
 * - `usageSource: intermediate` 防双计；
 * - `usage.raw` 日志剥离；
 * - `*_local` 后缀字段。
 * 三者都是 agy-runtime 行为，不是 contracts 规则；ledger 事件 schema 的
 * strict() 已拒一切未知键，不需要也无法用向量表达它们。向量集只验证
 * contracts 的结构边界，不冒充覆盖 agy-shell 映射规则（design.md Risks 第四条）。
 */

type VectorKind = 'schema' | 'policy';
type Verdict = 'accept' | 'reject';

interface GoldenVector {
  id: string;
  kind: VectorKind;
  target: string;
  input: unknown;
  expected: Verdict;
}

interface ManifestEntry {
  id: string;
  kind: VectorKind;
  target: string;
  file: string;
  expected: Verdict;
}

interface ErrorCodeEntryJson {
  code: string;
  draft: boolean;
}

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const fixturesDir = join(packageRoot, 'fixtures');
const vectorsDir = join(fixturesDir, 'vectors');

const manifest = JSON.parse(readFileSync(join(fixturesDir, 'manifest.json'), 'utf8')) as {
  vectors: ManifestEntry[];
};
const manifestEntries = manifest.vectors;

const vectorFileNames = readdirSync(vectorsDir).filter((name) => name.endsWith('.json')).sort();
const vectorsById = new Map<string, GoldenVector>(
  vectorFileNames.map((name) => {
    const vector = JSON.parse(readFileSync(join(vectorsDir, name), 'utf8')) as GoldenVector;
    return [vector.id, vector];
  }),
);

const errorCodeCatalog = JSON.parse(
  readFileSync(join(packageRoot, 'data', 'error-codes.json'), 'utf8'),
) as { entries: ErrorCodeEntryJson[] };

/**
 * schema 类向量的 target → Zod 校验器映射（同时供判定与 target 合法性检查）。
 * session-key-components 的组合 schema 定义在 scripts/generate-artifacts.ts，
 * 这里按同样方式从 src 分量组合，不改语义；artifact-drift 测试保证提交的
 * JSON Schema 与该组合同步。
 */
const sessionKeyComponentsZod = z.object({
  callerId: callerKeyComponentSchema,
  identityId: identityKeyComponentSchema,
  podId: podKeyComponentSchema.optional(),
  sessionDigest: sessionDigestSchema,
});

const SCHEMA_TARGETS: Record<string, z.ZodType> = {
  channel1LedgerEventSchema: channel1LedgerEventSchema,
  channel2LedgerEventSchema: channel2LedgerEventSchema,
  channel3LedgerEventSchema: channel3LedgerEventSchema,
  credentialLifecycleEventSchema: credentialLifecycleEventSchema,
  identityStateEnum: identityStateSchema,
  sessionKeyComponentsSchema: sessionKeyComponentsZod,
  ledgerIngestEnvelopeSchema: ledgerIngestEnvelopeSchema,
};

const POLICY_TARGETS = [
  'errorCodeAvailability',
  'stickyKeyRoundtrip',
  'podHeartbeatKeyRoundtrip',
  'ledgerErrorClassBucket',
] as const;

const schemaVectors = manifestEntries
  .filter((entry) => entry.kind === 'schema')
  .map((entry) => vectorsById.get(entry.id))
  .filter((v): v is GoldenVector => v !== undefined);

const policyVectors = manifestEntries
  .filter((entry) => entry.kind === 'policy')
  .map((entry) => vectorsById.get(entry.id))
  .filter((v): v is GoldenVector => v !== undefined);

describe('golden vectors manifest 闭包（tasks 3.1）', () => {
  it('manifest 每个 id 唯一', () => {
    const ids = manifestEntries.map((entry) => entry.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('manifest 条目数与向量文件数一致（双向闭包）', () => {
    expect(manifestEntries.length).toBe(vectorFileNames.length);
    expect(new Set(manifestEntries.map((entry) => entry.file))).toEqual(
      new Set(vectorFileNames.map((name) => `vectors/${name}`)),
    );
  });

  for (const entry of manifestEntries) {
    it(`${entry.id}：向量文件与 manifest 条目一致`, () => {
      const vector = vectorsById.get(entry.id);
      expect(vector, `缺少向量文件 ${entry.file}`).toBeDefined();
      expect(vector?.id).toBe(entry.id);
      expect(vector?.kind).toBe(entry.kind);
      expect(vector?.target).toBe(entry.target);
      expect(vector?.expected).toBe(entry.expected);
      if (vector?.kind === 'schema') {
        expect(SCHEMA_TARGETS[vector.target], `未知 schema 类 target：${vector.target}`).toBeDefined();
      } else {
        expect(POLICY_TARGETS).toContain(vector.target);
      }
    });
  }
});

describe('schema 类向量喂 Zod 正本（tasks 3.2）', () => {
  for (const vector of schemaVectors) {
    it(`${vector.id}：${vector.target} 判定 ${vector.expected}`, () => {
      const schema = SCHEMA_TARGETS[vector.target];
      expect(schema, `未知 schema 类 target：${vector.target}`).toBeDefined();
      const accepted = schema.safeParse(vector.input).success;
      expect(accepted).toBe(vector.expected === 'accept');
    });
  }

  it('四个禁存代表键各有向量，均被拒', () => {
    const forbiddenIds = schemaVectors
      .filter((v) => v.id.startsWith('channel2-forbidden-'))
      .map((v) => v.id);
    expect(forbiddenIds).toEqual([
      'channel2-forbidden-employee-amount',
      'channel2-forbidden-employee-email',
      'channel2-forbidden-new-api-token',
      'channel2-forbidden-prompt-text',
    ]);
    for (const v of schemaVectors.filter((v) => forbiddenIds.includes(v.id))) {
      expect(channel2LedgerEventSchema.safeParse(v.input).success).toBe(false);
    }
  });

  it('非法 ISO 时间至少两条且均被拒（无歧义样例，两侧同判由 cross-validation 保证）', () => {
    const isoRejects = schemaVectors.filter((v) => v.id.includes('invalid-iso-time'));
    expect(isoRejects.length).toBeGreaterThanOrEqual(2);
    for (const v of isoRejects) {
      expect(channel2LedgerEventSchema.safeParse(v.input).success).toBe(false);
    }
  });

  it('身份状态七态各一条接受，另有未知状态被拒（枚举封闭）', () => {
    const stateAccepts = schemaVectors.filter((v) => v.kind === 'schema' && v.target === 'identityStateEnum' && v.expected === 'accept');
    expect(stateAccepts.length).toBe(7);
    expect(new Set(stateAccepts.map((v) => v.input))).toEqual(
      new Set(['reserve', 'cold', 'warm_idle', 'busy', 'rate_limited', 'cooldown', 'frozen']),
    );
    const stateRejects = schemaVectors.filter((v) => v.target === 'identityStateEnum' && v.expected === 'reject');
    expect(stateRejects.length).toBeGreaterThanOrEqual(1);
    for (const v of stateRejects) {
      expect(identityStateSchema.safeParse(v.input).success).toBe(false);
    }
  });
});

describe('policy 类向量：错误码可用性（tasks 3.2）', () => {
  const errorCodeVectors = policyVectors.filter((v) => v.target === 'errorCodeAvailability');

  function findEntry(code: string): ErrorCodeEntryJson | undefined {
    return errorCodeCatalog.entries.find((e) => e.code === code);
  }

  for (const vector of errorCodeVectors) {
    it(`${vector.id}：errorCodeSchema 判定 ${vector.expected}`, () => {
      const code = (vector.input as { code: string }).code;
      const accepted = errorCodeSchema.safeParse(code).success;
      expect(accepted).toBe(vector.expected === 'accept');

      // 与 data/error-codes.json 的 draft 标记交叉核对：
      // 可用码有条目且 draft=false；draft 码有条目且 draft=true；未登记码无条目。
      const entry = findEntry(code);
      if (vector.expected === 'accept') {
        expect(entry, `可用码 ${code} 必须在 data/error-codes.json 有条目`).toBeDefined();
        expect(entry?.draft).toBe(false);
      } else if (entry) {
        expect(entry.draft, `draft 码 ${code} 在目录中必须 draft=true`).toBe(true);
      } else {
        expect(entry, `未登记码 ${code} 不应出现在 data/error-codes.json`).toBeUndefined();
      }
    });
  }

  it('draft 向量逐条对应目录 draft=true 的条目（当前 3 条）', () => {
    const draftVectors = errorCodeVectors.filter((v) => v.id.includes('-draft-'));
    expect(draftVectors.length).toBe(3);
    for (const v of draftVectors) {
      const code = (v.input as { code: string }).code;
      expect(findEntry(code)?.draft, `${code} 必须是目录中的 draft 条目`).toBe(true);
      expect(errorCodeSchema.safeParse(code).success).toBe(false);
    }
  });

  it('可用码向量逐条对应目录 draft=false 的条目', () => {
    const availableVectors = errorCodeVectors.filter((v) => v.id.startsWith('error-code-available-'));
    expect(availableVectors.length).toBeGreaterThanOrEqual(2);
    for (const v of availableVectors) {
      const code = (v.input as { code: string }).code;
      const entry = findEntry(code);
      expect(entry?.draft, `${code} 在目录中必须 draft=false`).toBe(false);
      expect(errorCodeSchema.safeParse(code).success).toBe(true);
    }
  });

  it('未登记码向量在目录中无条目', () => {
    const unregisteredVectors = errorCodeVectors.filter((v) => v.id.includes('unregistered'));
    expect(unregisteredVectors.length).toBeGreaterThanOrEqual(1);
    for (const v of unregisteredVectors) {
      const code = (v.input as { code: string }).code;
      expect(findEntry(code)).toBeUndefined();
      expect(errorCodeSchema.safeParse(code).success).toBe(false);
    }
  });
});

describe('policy 类向量：台账 error_class 词表→分类桶映射（complete-ledger-pipeline 1.1）', () => {
  const bucketVectors = policyVectors.filter((v) => v.target === 'ledgerErrorClassBucket');

  interface ClassificationInput {
    error_class: string;
    bucket: string;
  }

  it('分类向量覆盖三个桶且至少含一条未登记字符串', () => {
    const inputs = bucketVectors.map((v) => v.input as ClassificationInput);
    expect(new Set(inputs.map((i) => i.bucket))).toEqual(
      new Set(['rate_limited', 'forbidden', 'unclassified']),
    );
    expect(inputs.some((i) => !LEDGER_ERROR_CLASS_VALUES.includes(i.error_class as never))).toBe(true);
  });

  for (const vector of bucketVectors) {
    it(`${vector.id}：classifyLedgerErrorClass → ${JSON.stringify(vector.input)}`, () => {
      const input = vector.input as ClassificationInput;
      // 「词表→分类桶」映射断言：分类结果必须等于向量声明的桶（D8）。
      expect(classifyLedgerErrorClass(input.error_class)).toBe(input.bucket);
      expect(vector.expected).toBe('accept');
    });
  }
});

describe('policy 类向量：粘性键 build/parse 往返（tasks 3.2）', () => {
  const roundtripVectors = policyVectors.filter((v) => v.target === 'stickyKeyRoundtrip');

  interface RoundtripInput {
    caller_id?: string;
    session_digest?: string;
    expected_sticky_key?: string;
    key?: string;
  }

  for (const vector of roundtripVectors) {
    it(`${vector.id}：${vector.expected}`, () => {
      const input = vector.input as RoundtripInput;
      if (vector.expected === 'accept') {
        // 构造结果符合既定格式，解析结果还原输入（spec「缓存键往返」场景）。
        const built = buildStickyKey(input.caller_id as string, input.session_digest as string);
        expect(built).toBe(input.expected_sticky_key);
        expect(parseStickyKey(built)).toEqual({
          callerId: input.caller_id,
          sessionDigest: input.session_digest,
        });
      } else if (input.key !== undefined) {
        // 解析侧：结构非法的键返回 undefined。
        expect(parseStickyKey(input.key)).toBeUndefined();
      } else {
        // 构造侧：非法分量抛 ZodError。
        expect(() => buildStickyKey(input.caller_id as string, input.session_digest as string)).toThrow(
          z.ZodError,
        );
      }
    });
  }
});

describe('policy 类向量：副本心跳键 build/parse 往返（harden-dispatch-state-machine tasks 1.2）', () => {
  const heartbeatVectors = policyVectors.filter((v) => v.target === 'podHeartbeatKeyRoundtrip');

  interface HeartbeatInput {
    pod_id?: string;
    expected_pod_key?: string;
    key?: string;
  }

  for (const vector of heartbeatVectors) {
    it(`${vector.id}：${vector.expected}`, () => {
      const input = vector.input as HeartbeatInput;
      if (vector.expected === 'accept') {
        const built = buildPodHeartbeatKey(input.pod_id as string);
        expect(built).toBe(input.expected_pod_key);
        expect(parsePodHeartbeatKey(built)).toEqual({ podId: input.pod_id });
      } else if (input.key !== undefined) {
        expect(parsePodHeartbeatKey(input.key)).toBeUndefined();
      } else {
        expect(() => buildPodHeartbeatKey(input.pod_id as string)).toThrow(z.ZodError);
      }
    });
  }
});
