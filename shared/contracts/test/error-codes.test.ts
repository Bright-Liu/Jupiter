import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  AVAILABLE_ERROR_CODES,
  ERROR_CODE_CATALOG,
  errorCodeEntrySchema,
  errorCodeSchema,
} from '../src/error-codes.js';

/**
 * 与 seat-router 已实现错误类型的一致性校验。
 *
 * 只把 `services/seat-router/src/errors.ts` 当作文本读取解析，不 import 其代码，
 * 因此本包依赖列表不包含 services/ 下任何包（spec「独立编译」场景）。
 * seat-router 侧错误类型变更会在这里直接暴露为失败，提示同步更新目录。
 */

const SEAT_ROUTER_ERRORS_PATH = fileURLToPath(
  new URL('../../../services/seat-router/src/errors.ts', import.meta.url),
);

function parseImplementedErrors(source: string): {
  unionCodes: string[];
  statusByCode: Map<string, number>;
  retryableCodes: string[];
} {
  const unionCodes = [...source.matchAll(/^\s*\| '([a-z0-9_]+)'/gm)].map((m) => {
    const code = m[1];
    if (code === undefined) throw new Error('正则分组缺失');
    return code;
  });

  const statusBlock = source.match(/const STATUS_BY_CODE[^{]*\{([\s\S]*?)\};/)?.[1] ?? '';
  const statusByCode = new Map<string, number>();
  for (const match of statusBlock.matchAll(/([a-z0-9_]+):\s*(\d{3}),/g)) {
    const code = match[1];
    const status = match[2];
    if (code === undefined || status === undefined) throw new Error('正则分组缺失');
    statusByCode.set(code, Number(status));
  }

  const retryableBlock = source.match(/const RETRYABLE_CODES[\s\S]*?\(\[([\s\S]*?)\]\);/)?.[1] ?? '';
  const retryableCodes = [...retryableBlock.matchAll(/'([a-z0-9_]+)'/g)].map((m) => {
    const code = m[1];
    if (code === undefined) throw new Error('正则分组缺失');
    return code;
  });

  return { unionCodes, statusByCode, retryableCodes };
}

const implemented = parseImplementedErrors(readFileSync(SEAT_ROUTER_ERRORS_PATH, 'utf8'));
const nonDraft = ERROR_CODE_CATALOG.filter((e) => !e.draft);

describe('错误码目录与 seat-router 实现一致性', () => {
  it('非 draft 错误码集合与 AppErrorCode 联合类型完全一致', () => {
    expect(new Set(nonDraft.map((e) => e.code))).toEqual(new Set(implemented.unionCodes));
  });

  it('每个非 draft 错误码的 HTTP 状态与 STATUS_BY_CODE 一致', () => {
    for (const entry of nonDraft) {
      expect(implemented.statusByCode.get(entry.code), entry.code).toBe(entry.httpStatus);
    }
  });

  it('Retry-After 语义集合与实现 RETRYABLE_CODES 一致', () => {
    const catalogRetryable = nonDraft.filter((e) => e.retry === 'retry_after').map((e) => e.code);
    expect(new Set(catalogRetryable)).toEqual(new Set(implemented.retryableCodes));
  });

  it('401、403、429、503 拒绝分类全部在目录内', () => {
    const statuses = new Set(nonDraft.map((e) => e.httpStatus));
    for (const status of [401, 403, 429, 503]) {
      expect(statuses.has(status), String(status)).toBe(true);
    }
  });
});

describe('draft 错误码不可用', () => {
  it('draft 码不在可用集合内，也不在 seat-router 已实现集合内', () => {
    const drafts = ERROR_CODE_CATALOG.filter((e) => e.draft);
    expect(drafts.length).toBeGreaterThan(0);
    for (const entry of drafts) {
      expect(AVAILABLE_ERROR_CODES).not.toContain(entry.code);
      expect(implemented.unionCodes).not.toContain(entry.code);
    }
  });

  it('errorCodeSchema 拒绝 draft 码与未登记码，接受可用码', () => {
    for (const entry of ERROR_CODE_CATALOG.filter((e) => e.draft)) {
      expect(errorCodeSchema.safeParse(entry.code).success).toBe(false);
    }
    expect(errorCodeSchema.safeParse('totally_unknown_code').success).toBe(false);
    expect(errorCodeSchema.safeParse('model_not_allowed').success).toBe(true);
  });
});

describe('目录条目自校验', () => {
  it('全部条目符合 errorCodeEntrySchema', () => {
    for (const entry of ERROR_CODE_CATALOG) {
      expect(errorCodeEntrySchema.safeParse(entry).success, entry.code).toBe(true);
    }
  });
});
