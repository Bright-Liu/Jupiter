import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import type { Pool } from 'pg';
import { describe, expect, it } from 'vitest';

import { PgAdmissionStore } from '../../../src/admission/pg-store.js';

/**
 * PgAdmissionStore 的纯单元测试：不连真实 PostgreSQL，用假 Pool 返回夹具行。
 * 重点断言三件事：SQL 与 seat-router 原实现逐字同句（同列名、同条件、同参数化）、
 * 行映射字段齐全、除 touchLastUsed 外全文件无任何写语句（只读纪律的可执行证明）。
 */

interface RecordedQuery {
  sql: string;
  values: unknown[];
}

/** 假 Pool：记录每次 query 的 SQL 与参数，返回给定的夹具行。 */
function fakePool(rows: Record<string, unknown>[]): { pool: Pool; queries: RecordedQuery[] } {
  const queries: RecordedQuery[] = [];
  const pool = {
    query: async (sql: string, values?: unknown[]) => {
      queries.push({ sql, values: values ?? [] });
      return { rows: [...rows] };
    },
  };
  return { pool: pool as unknown as Pool, queries };
}

const API_KEY_ROW = {
  key_id: 'k-1',
  caller_id: 'caller-1',
  key_prefix: 'sk-seat-abc123',
  key_hash: 'a'.repeat(64),
  status: 'active',
  expires_at: new Date('2030-01-01T00:00:00Z'),
  last_used_at: new Date('2026-12-01T00:00:00Z'),
  created_at: new Date('2026-01-01T00:00:00Z'),
  revoked_at: null,
};

const CALLER_ROW = {
  caller_id: 'caller-1',
  display_name: '接入方一',
  owner: 'team-a',
  status: 'enabled',
  rpm_limit: 60,
  max_concurrency: 4,
  allowed_cidrs: ['10.0.0.0/8'],
  created_at: new Date('2026-01-01T00:00:00Z'),
  updated_at: new Date('2026-02-01T00:00:00Z'),
};

const PATTERN_ROWS = [
  { caller_id: 'caller-1', pattern: 'ge-a', created_at: new Date('2026-01-01T00:00:00Z') },
  { caller_id: 'caller-1', pattern: 'ge-b', created_at: new Date('2026-01-02T00:00:00Z') },
];

/** pg-store.ts 源码本体，用于只读纪律的全文件扫描。 */
const STORE_SOURCE = readFileSync(
  fileURLToPath(new URL('../../../src/admission/pg-store.ts', import.meta.url)),
  'utf8'
);

describe('PgAdmissionStore.findByHash', () => {
  it('uses the seat-router SELECT over api_keys with a parameterized hash and maps every column', async () => {
    const { pool, queries } = fakePool([API_KEY_ROW]);
    const store = new PgAdmissionStore(pool);

    const record = await store.findByHash('hash-x');

    expect(queries).toHaveLength(1);
    const { sql, values } = queries[0] as RecordedQuery;
    // 列清单与 seat-router key-repository.ts 的 KEY_COLUMNS 逐字一致。
    expect(sql).toContain(
      'SELECT key_id, caller_id, key_prefix, key_hash, status, expires_at, last_used_at, created_at, revoked_at'
    );
    expect(sql).toContain('FROM api_keys');
    expect(sql).toContain('WHERE key_hash = $1');
    expect(values).toEqual(['hash-x']);

    expect(record).toEqual({
      keyId: 'k-1',
      callerId: 'caller-1',
      keyPrefix: 'sk-seat-abc123',
      keyHash: 'a'.repeat(64),
      status: 'active',
      expiresAt: new Date('2030-01-01T00:00:00Z'),
      lastUsedAt: new Date('2026-12-01T00:00:00Z'),
      createdAt: new Date('2026-01-01T00:00:00Z'),
      revokedAt: null,
    });
  });

  it('returns null when no row matches the hash', async () => {
    const { pool } = fakePool([]);
    const store = new PgAdmissionStore(pool);

    const record = await store.findByHash('missing');

    expect(record).toBeNull();
  });
});

describe('PgAdmissionStore.touchLastUsed', () => {
  it('only updates last_used_at with the per-minute throttle condition and correct parameters', async () => {
    const { pool, queries } = fakePool([API_KEY_ROW]);
    const store = new PgAdmissionStore(pool);
    const now = new Date('2026-12-23T10:00:00Z');

    const record = await store.touchLastUsed('k-1', now);

    expect(queries).toHaveLength(1);
    const { sql, values } = queries[0] as RecordedQuery;
    // SQL 与 seat-router key-repository.ts 同款：SET 只碰 last_used_at，
    // WHERE 带 key_id 与每分钟一次的节流条件。
    expect(sql).toContain('UPDATE api_keys SET last_used_at = $2');
    expect(sql).toContain(
      "WHERE key_id = $1 AND (last_used_at IS NULL OR last_used_at < $2::timestamptz - interval '1 minute')"
    );
    expect(values).toEqual(['k-1', now]);
    expect(record).toEqual({
      keyId: 'k-1',
      callerId: 'caller-1',
      keyPrefix: 'sk-seat-abc123',
      keyHash: 'a'.repeat(64),
      status: 'active',
      expiresAt: new Date('2030-01-01T00:00:00Z'),
      lastUsedAt: new Date('2026-12-01T00:00:00Z'),
      createdAt: new Date('2026-01-01T00:00:00Z'),
      revokedAt: null,
    });
  });

  it('returns null when the throttle window has not elapsed or the key is missing', async () => {
    const { pool } = fakePool([]);
    const store = new PgAdmissionStore(pool);

    const record = await store.touchLastUsed('missing', new Date());

    expect(record).toBeNull();
  });
});

describe('PgAdmissionStore.findById', () => {
  it('uses the seat-router SELECT over callers with a parameterized id and maps every column', async () => {
    const { pool, queries } = fakePool([CALLER_ROW]);
    const store = new PgAdmissionStore(pool);

    const record = await store.findById('caller-1');

    expect(queries).toHaveLength(1);
    const { sql, values } = queries[0] as RecordedQuery;
    // 列清单与 seat-router caller-repository.ts 的 CALLER_COLUMNS 逐字一致。
    expect(sql).toContain(
      'SELECT caller_id, display_name, owner, status, rpm_limit, max_concurrency, allowed_cidrs, created_at, updated_at'
    );
    expect(sql).toContain('FROM callers');
    expect(sql).toContain('WHERE caller_id = $1');
    expect(values).toEqual(['caller-1']);

    expect(record).toEqual({
      callerId: 'caller-1',
      displayName: '接入方一',
      owner: 'team-a',
      status: 'enabled',
      rpmLimit: 60,
      maxConcurrency: 4,
      allowedCidrs: ['10.0.0.0/8'],
      createdAt: new Date('2026-01-01T00:00:00Z'),
      updatedAt: new Date('2026-02-01T00:00:00Z'),
    });
  });

  it('returns null when the caller does not exist', async () => {
    const { pool } = fakePool([]);
    const store = new PgAdmissionStore(pool);

    const record = await store.findById('ghost');

    expect(record).toBeNull();
  });
});

describe('PgAdmissionStore.listModelPatterns', () => {
  it('uses the seat-router SELECT over caller_models ordered by pattern and maps every row', async () => {
    const { pool, queries } = fakePool(PATTERN_ROWS);
    const store = new PgAdmissionStore(pool);

    const patterns = await store.listModelPatterns('caller-1');

    expect(queries).toHaveLength(1);
    const { sql, values } = queries[0] as RecordedQuery;
    expect(sql).toContain('SELECT caller_id, pattern, created_at FROM caller_models');
    expect(sql).toContain('WHERE caller_id = $1');
    expect(sql).toContain('ORDER BY pattern');
    expect(values).toEqual(['caller-1']);

    expect(patterns).toEqual([
      { callerId: 'caller-1', pattern: 'ge-a', createdAt: new Date('2026-01-01T00:00:00Z') },
      { callerId: 'caller-1', pattern: 'ge-b', createdAt: new Date('2026-01-02T00:00:00Z') },
    ]);
  });

  it('returns an empty list when the caller has no granted patterns', async () => {
    const { pool } = fakePool([]);
    const store = new PgAdmissionStore(pool);

    const patterns = await store.listModelPatterns('caller-1');

    expect(patterns).toEqual([]);
  });
});

describe('PgAdmissionStore read-only discipline', () => {
  it('contains exactly one write statement (touchLastUsed) and no other write keywords anywhere', () => {
    // 全文件唯一的写语句就是 touchLastUsed 里的那句：大写 UPDATE 关键字恰好出现一次。
    const updateCount = (STORE_SOURCE.match(/\bUPDATE\b/g) ?? []).length;
    expect(updateCount).toBe(1);

    // 剥掉 touchLastUsed 整个方法（非贪婪到方法自身的两空格收括号）后，
    // 剩余源码不得再出现任何大小写形式的写语句关键字。
    const withoutTouch = STORE_SOURCE.replace(/  async touchLastUsed\([\s\S]*?\n  \}\n/, '');
    expect(withoutTouch).not.toMatch(/\b(update|insert|delete)\b/i);
    // 剥除正则必须真的删掉了内容（否则上一条断言没有证明力）。
    expect(withoutTouch.length).toBeLessThan(STORE_SOURCE.length);
    expect(withoutTouch).not.toContain('UPDATE');
  });
});
