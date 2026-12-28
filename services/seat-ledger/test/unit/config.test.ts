/**
 * config 纯单测（complete-ledger-pipeline tasks 1.4 / design.md D2、D13）。
 *
 * 覆盖：缺省值齐备、三组 token 跨字段规则（admin/ops/writer 至少一组非空）、
 * 非法值只报变量名不含值、保留期 0 是合法值（关闭清理）、正整数配置拒绝 0。
 */

import { describe, expect, it } from 'vitest';

import { ConfigError, loadConfig } from '../../src/config.js';

const BASE_ENV = {
  DATABASE_URL: 'postgres://postgres:postgres@localhost:5433/seat_ledger',
  ADMIN_TOKENS: 'adm-token',
} as const;

describe('loadConfig 缺省值（tasks 1.4）', () => {
  it('仅 DATABASE_URL + ADMIN_TOKENS 时全部新配置取缺省', () => {
    const config = loadConfig(BASE_ENV);
    expect(config.writerTokens).toEqual([]);
    expect(config.ingestMaxBatch).toBe(200);
    expect(config.bodyLimitBytes).toBe(1_048_576);
    expect(config.queryMaxRangeDays).toBe(31);
    expect(config.retentionDays).toBe(180);
    expect(config.aggregateRetentionDays).toBe(400);
    expect(config.port).toBe(3100);
  });

  it('LEDGER_WRITER_TOKENS 逗号分隔并去除空白与空项', () => {
    const config = loadConfig({
      ...BASE_ENV,
      LEDGER_WRITER_TOKENS: ' w1 , w2,, w3 ',
    });
    expect(config.writerTokens).toEqual(['w1', 'w2', 'w3']);
  });

  it('仅部署写入面的最小形态：只配 LEDGER_WRITER_TOKENS 也可用', () => {
    const config = loadConfig({
      DATABASE_URL: BASE_ENV.DATABASE_URL,
      LEDGER_WRITER_TOKENS: 'w1',
    });
    expect(config.writerTokens).toEqual(['w1']);
    expect(config.adminTokens).toEqual([]);
    expect(config.opsTokens).toEqual([]);
  });
});

describe('loadConfig 跨字段规则', () => {
  it('三组 token 全空：报三个变量名且不含值', () => {
    try {
      loadConfig({ DATABASE_URL: BASE_ENV.DATABASE_URL });
      throw new Error('should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      const message = (error as ConfigError).message;
      for (const name of ['ADMIN_TOKENS', 'OPS_TOKENS', 'LEDGER_WRITER_TOKENS']) {
        expect(message).toContain(name);
      }
      expect(message).not.toContain('adm-token');
      expect(message).not.toContain('w1');
    }
  });
});

describe('loadConfig 非法值', () => {
  const cases: Array<{ env: Record<string, string>; name: string }> = [
    { env: { LEDGER_INGEST_MAX_BATCH: '0' }, name: 'LEDGER_INGEST_MAX_BATCH' },
    { env: { LEDGER_INGEST_MAX_BATCH: '-3' }, name: 'LEDGER_INGEST_MAX_BATCH' },
    { env: { LEDGER_INGEST_MAX_BATCH: 'abc' }, name: 'LEDGER_INGEST_MAX_BATCH' },
    { env: { LEDGER_BODY_LIMIT_BYTES: '0' }, name: 'LEDGER_BODY_LIMIT_BYTES' },
    { env: { LEDGER_QUERY_MAX_RANGE_DAYS: 'x' }, name: 'LEDGER_QUERY_MAX_RANGE_DAYS' },
    { env: { LEDGER_AGGREGATE_RETENTION_DAYS: '-1' }, name: 'LEDGER_AGGREGATE_RETENTION_DAYS' },
  ];
  for (const { env, name } of cases) {
    it(`${name} 非法时 ConfigError 只报变量名`, () => {
      expect(() => loadConfig({ ...BASE_ENV, ...env })).toThrow(ConfigError);
      try {
        loadConfig({ ...BASE_ENV, ...env });
      } catch (error) {
        expect((error as ConfigError).message).toContain(name);
        for (const [key, value] of Object.entries(env)) {
          expect((error as ConfigError).message).not.toContain(String(value));
          void key;
        }
      }
    });
  }

  it('保留期 0 是合法值（关闭该类清理）', () => {
    const config = loadConfig({ ...BASE_ENV, LEDGER_RETENTION_DAYS: '0', LEDGER_AGGREGATE_RETENTION_DAYS: '0' });
    expect(config.retentionDays).toBe(0);
    expect(config.aggregateRetentionDays).toBe(0);
  });

  it('非法项与缺失项合并在同一条错误里', () => {
    try {
      loadConfig({ LEDGER_INGEST_MAX_BATCH: 'bad' });
      throw new Error('should have thrown');
    } catch (error) {
      const message = (error as ConfigError).message;
      expect(message).toContain('DATABASE_URL');
      expect(message).toContain('LEDGER_INGEST_MAX_BATCH');
    }
  });
});
