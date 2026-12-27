import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { PoolOptions } from 'pg';

import { createAdmissionPool } from '../../../src/admission/pool.js';

/**
 * 准入存储连接池的单元测试。
 *
 * pg 的 Pool 用 vi.mock 替换成记录构造参数与事件监听器的假件，不连真实数据库。
 * 覆盖三点：每个新连接固定 search_path、空闲连接的 error 事件有监听、日志里的
 * 错误文本先脱敏。
 */

/** 假 Pool 捕获到的构造参数与已注册的事件监听器。 */
const captured = vi.hoisted(() => ({
  options: undefined as PoolOptions | undefined,
  handlers: new Map<string, (...args: unknown[]) => void>(),
}));

vi.mock('pg', () => {
  class FakePool {
    constructor(options: PoolOptions) {
      captured.options = options;
    }
    on(event: string, handler: (...args: unknown[]) => void): FakePool {
      captured.handlers.set(event, handler);
      return this;
    }
  }
  return { Pool: FakePool };
});

/** 结构化 warn 收集桩。 */
function collectWarn(): { logger: { warn: (obj: object, msg: string) => void }; lines: Array<{ obj: object; msg: string }> } {
  const lines: Array<{ obj: object; msg: string }> = [];
  return { logger: { warn: (obj, msg) => lines.push({ obj, msg }) }, lines };
}

beforeEach(() => {
  captured.options = undefined;
  captured.handlers.clear();
});

describe('createAdmissionPool', () => {
  it('每个新连接进入连接池之前先执行 SET search_path TO seat_control', async () => {
    const queries: string[] = [];
    createAdmissionPool('postgres://user:pw@db.invalid/seat');

    const onConnect = captured.options?.onConnect;
    expect(onConnect).toBeDefined();
    await onConnect?.({ query: async (sql: string) => {
      queries.push(sql);
      return { rows: [] };
    } } as never);

    expect(queries).toEqual(['SET search_path TO seat_control']);
  });

  it('连接串原样交给 pg，不改写也不追加参数', () => {
    const dsn = 'postgres://user:pw@db.invalid/seat';
    createAdmissionPool(dsn);
    expect(captured.options?.connectionString).toBe(dsn);
  });

  it('空闲连接的 error 事件有监听：不向进程抛出，只打一条脱敏后的 warn', () => {
    const { logger, lines } = collectWarn();
    createAdmissionPool('postgres://user:pw@db.invalid/seat', logger);

    const handler = captured.handlers.get('error');
    expect(handler).toBeDefined();
    const thrown = (() => {
      try {
        handler?.(new Error('connection terminated by server (Bearer abc.def)'));
        return null;
      } catch (err) {
        return err;
      }
    })();
    expect(thrown).toBeNull();

    expect(lines).toHaveLength(1);
    expect(lines[0]?.msg).toBe('postgres pool client error');
    expect(lines[0]?.obj).toEqual({ error: 'connection terminated by server ([REDACTED])' });
  });
});
