import type { Pool } from 'pg';
import { describe, expect, it } from 'vitest';

import {
  type CapacityConfigRecord,
  CapacityConfigRepository,
} from '../../src/capacity/capacity-config-repository.js';
import { CapacityControlService } from '../../src/capacity/capacity-routes.js';
import type { QueryRunner } from '../../src/db/client.js';

/**
 * 容量配置行锁单元测试（complete-capacity-runtime tasks 1.1-1.3，design D2）。
 *
 * 不连真实 PG：仓库级用假 QueryRunner 捕获 SQL 文本；服务级用脚本化假 PoolClient
 * 模拟事务（BEGIN/COMMIT/ROLLBACK + FOR UPDATE 行锁门闩 + 脚本化 INSERT 回行），
 * 断言：
 * - getForUpdate 的 SQL 含 `for update` 且 WHERE 固定 config_key='global'（task 1.1）；
 * - updateConfig 事务语句次序 BEGIN → FOR UPDATE select → put upsert（task 1.2）；
 * - 校验失败走 ROLLBACK 且零 put/audit/event（task 1.2）；
 * - 门闩让两个并发 updateConfig 的「读-校验-写」临界区不重叠，后到事务按先提交者
 *   的现状判定（越 merged 上限时 400 invalid_capacity_params、无写入）（task 1.3）。
 * 门闩用 promise 等待，不使用真实定时器睡眠。
 */

/** 固定基准毫秒；时间不参与断言语义，仅填 updated_at。 */
const T0 = 1_700_000_000_000;

const ACTOR = { actor: 'ops-alice', actorRole: 'ops' as const };
const CTX = { sourceIp: '10.0.0.8', correlationId: 'corr-cfg-lock' };

/** 构造一行完整合法的 capacity_config 行（pg 形态：int8 冷却/评估列为字符串）。 */
function makeConfigRow(overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    config_key: 'global',
    mode: 'manual',
    active_target: 0,
    max_total_slots: 8,
    max_active_identities: 1,
    max_new_logins_per_hour: 0,
    max_identity_turnover_percent: 0,
    scale_up_step_max: 4,
    scale_down_step_max: 2,
    scale_up_cooldown_ms: '300000',
    scale_down_cooldown_ms: '1800000',
    evaluation_interval_ms: '60000',
    daily_pool: null,
    version: 1,
    updated_by: 'seed',
    updated_at: new Date(T0),
    ...overrides,
  };
}

// ---- 仓库级：getForUpdate 的 SQL 形态与行映射（task 1.1） ----

describe('CapacityConfigRepository.getForUpdate', () => {
  it('SQL 含 for update（大小写不敏感）且 WHERE 固定 config_key = global；命中行映射为记录', async () => {
    const statements: string[] = [];
    const runner: QueryRunner = {
      query: async (sql: string) => {
        statements.push(sql);
        return { rows: [makeConfigRow({ active_target: 3 })], rowCount: 1 } as never;
      },
    } as unknown as QueryRunner;

    const record = await new CapacityConfigRepository(runner).getForUpdate();

    expect(record).not.toBeNull();
    expect(record?.activeTarget).toBe(3);
    expect(record?.version).toBe(1);
    expect(statements).toHaveLength(1);
    expect(statements[0]).toMatch(/for update/i);
    expect(statements[0]).toMatch(/WHERE\s+config_key = 'global'/);
    // 参数化无字符串拼接：语句内不得出现 $1 之外的插值痕迹（这里本就不带参数）。
    expect(statements[0]).not.toMatch(/\$\{|\+ /);
  });

  it('表为空（无行）返回 null', async () => {
    const runner: QueryRunner = {
      query: async () => ({ rows: [], rowCount: 0 }) as never,
    } as unknown as QueryRunner;
    const record = await new CapacityConfigRepository(runner).getForUpdate();
    expect(record).toBeNull();
  });
});

// ---- 服务级：脚本化事务假件 ----

/** 一次假事务内被记录的语句事件（带连接标识，供临界区不重叠断言）。 */
interface TxEvent {
  client: string;
  sql: string;
}

/**
 * 脚本化假 pool：
 * - 每次 connect() 发一个新假客户端（并发 updateConfig 各占一条连接）；
 * - SELECT ... FOR UPDATE 充当行锁入口：经共享门闩串行（后到者等先到者 COMMIT/ROLLBACK），
 *   返回「当前已提交状态」的配置行（脚本可在事务提交时改写）；
 * - INSERT INTO capacity_config 返回脚本提供的 putReturnRow；
 * - INSERT INTO admin_audit 返回最小合法审计行（AuditRepository.append 对空行抛错）；
 * - INSERT INTO scheduling_events / BEGIN / COMMIT / ROLLBACK 返回空结果。
 */
function makeScriptedPool(options: {
  /** 测试开始时的已提交配置行；null = 表为空。 */
  initialRow: Record<string, unknown> | null;
  /** put（INSERT INTO capacity_config）的 RETURNING 脚本行。 */
  putReturnRow: Record<string, unknown>;
}) {
  const events: TxEvent[] = [];
  let committedRow = options.initialRow;
  const lock = {
    holder: null as string | null,
    waiters: [] as Array<() => void>,
    async acquire(id: string): Promise<void> {
      while (this.holder !== null && this.holder !== id) {
        await new Promise<void>((resolve) => this.waiters.push(resolve));
      }
      this.holder = id;
    },
    release(id: string): void {
      if (this.holder === id) {
        this.holder = null;
        this.waiters.shift()?.();
      }
    },
  };

  function makeClient(id: string) {
    return {
      query: async (sql: string): Promise<{ rows: unknown[]; rowCount: number }> => {
        if (/FOR UPDATE/i.test(sql)) {
          // 事件记录在门闩之后：位置反映真实拿到行锁的时刻（临界区入口）。
          await lock.acquire(id);
          events.push({ client: id, sql });
          return { rows: committedRow === null ? [] : [committedRow], rowCount: committedRow === null ? 0 : 1 };
        }
        events.push({ client: id, sql });
        if (/FOR UPDATE/i.test(sql)) {
          await lock.acquire(id);
          return { rows: committedRow === null ? [] : [committedRow], rowCount: committedRow === null ? 0 : 1 };
        }
        if (/^COMMIT$/.test(sql.trim())) {
          committedRow = options.putReturnRow; // 脚本：提交即让 put 行成为已提交现状。
          lock.release(id);
          return { rows: [], rowCount: 0 };
        }
        if (/^ROLLBACK$/.test(sql.trim())) {
          lock.release(id);
          return { rows: [], rowCount: 0 };
        }
        if (/INSERT INTO capacity_config/.test(sql)) {
          return { rows: [options.putReturnRow], rowCount: 1 };
        }
        if (/INSERT INTO admin_audit/.test(sql)) {
          return {
            rows: [
              {
                audit_id: '1',
                actor: 'ops-alice',
                actor_role: 'ops',
                action: 'capacity.config_update',
                caller_id: null,
                key_id: null,
                correlation_id: 'corr-cfg-lock',
                source_ip: '10.0.0.8',
                before_data: null,
                after_data: null,
                created_at: new Date(T0),
              },
            ],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 0 };
      },
      release: () => undefined,
    };
  }

  let clientCounter = 0;
  const pool = { connect: async () => makeClient(`c${clientCounter++}`) } as unknown as Pool;
  return { pool, events };
}

/** 事件序列的紧凑视图（客户端标识 + 完整 SQL 文本，供子串匹配断言）。 */
function summarize(events: TxEvent[]): string[] {
  return events.map((event) => `${event.client}:${event.sql}`);
}

describe('CapacityControlService.updateConfig 行锁事务（task 1.2）', () => {
  it('语句次序：BEGIN → 含 FOR UPDATE 的 select → capacity_config upsert → 审计 → 事件 → COMMIT', async () => {
    const { pool, events } = makeScriptedPool({
      initialRow: makeConfigRow(),
      putReturnRow: makeConfigRow({ active_target: 2, max_active_identities: 2, version: 2, updated_by: 'ops-alice' }),
    });
    const service = new CapacityControlService({
      pool,
      config: new CapacityConfigRepository(pool),
      drains: { countCompletedIdentitySince: async () => 0 },
    });

    const record = await service.updateConfig(ACTOR, { activeTarget: 2, maxActiveIdentities: 2, reason: 'raise' }, CTX);

    expect(record.activeTarget).toBe(2);
    expect(record.maxActiveIdentities).toBe(2);
    const summary = summarize(events);
    const beginIdx = summary.findIndex((entry) => entry.includes('BEGIN'));
    const forUpdateIdx = summary.findIndex((entry) => /FOR UPDATE/i.test(entry));
    const putIdx = summary.findIndex((entry) => entry.includes('INSERT INTO capacity_config'));
    const auditIdx = summary.findIndex((entry) => entry.includes('INSERT INTO admin_audit'));
    const eventIdx = summary.findIndex((entry) => entry.includes('INSERT INTO scheduling_events'));
    const commitIdx = summary.findIndex((entry) => entry.includes('COMMIT'));
    expect(beginIdx).toBeGreaterThanOrEqual(0);
    expect(forUpdateIdx).toBeGreaterThan(beginIdx);
    expect(putIdx).toBeGreaterThan(forUpdateIdx);
    expect(auditIdx).toBeGreaterThan(putIdx);
    expect(eventIdx).toBeGreaterThan(auditIdx);
    expect(commitIdx).toBeGreaterThan(eventIdx);
  });

  it('校验失败：越 merged 上限 → 400 invalid_capacity_params，ROLLBACK 且零 put/audit/event', async () => {
    const { pool, events } = makeScriptedPool({
      initialRow: makeConfigRow({ max_active_identities: 1 }),
      putReturnRow: makeConfigRow(),
    });
    const service = new CapacityControlService({
      pool,
      config: new CapacityConfigRepository(pool),
      drains: { countCompletedIdentitySince: async () => 0 },
    });

    await expect(
      service.updateConfig(ACTOR, { activeTarget: 3, reason: 'exceed' }, CTX)
    ).rejects.toMatchObject({ code: 'invalid_capacity_params', statusCode: 400 });

    const summary = summarize(events);
    expect(summary.some((entry) => entry.includes('ROLLBACK'))).toBe(true);
    expect(summary.some((entry) => entry.includes('INSERT INTO capacity_config'))).toBe(false);
    expect(summary.some((entry) => entry.includes('INSERT INTO admin_audit'))).toBe(false);
    expect(summary.some((entry) => entry.includes('INSERT INTO scheduling_events'))).toBe(false);
  });
});

describe('并发 PATCH 的行锁串行化（task 1.3）', () => {
  it('两个并发 updateConfig 临界区不重叠；后到事务按先提交现状判定并 400（无写入）', async () => {
    // 已提交现状：active_target=0、max_active_identities=5。
    // 事务 A：{ maxActiveIdentities: 2, activeTarget: 2 } —— 对现状合法，提交后现状变为 (2,2)。
    // 事务 B：{ activeTarget: 3 } —— 对「旧现状」合法（3 ≤ 5），对「新现状」越限（3 > 2）。
    // 行锁保证 B 在 A 提交后才能读 before，因此 B 必须按新现状被拒；无锁旧实现下 B 会
    // 基于旧版本通过并覆盖 A 的写入（丢失更新）。
    const afterARow = makeConfigRow({
      active_target: 2,
      max_active_identities: 2,
      version: 2,
      updated_by: 'ops-alice',
    });
    const { pool, events } = makeScriptedPool({ initialRow: makeConfigRow({ max_active_identities: 5 }), putReturnRow: afterARow });
    const service = new CapacityControlService({
      pool,
      config: new CapacityConfigRepository(pool),
      drains: { countCompletedIdentitySince: async () => 0 },
    });

    const [resultA, errorB] = await Promise.all([
      service.updateConfig(ACTOR, { maxActiveIdentities: 2, activeTarget: 2, reason: 'tighten-limit' }, CTX),
      service.updateConfig(ACTOR, { activeTarget: 3, reason: 'raise-target' }, CTX).then(
        (value) => ['ok', value] as const,
        (error: unknown) => ['err', error] as const
      ),
    ]);

    // A 成功提交；B 以 400 invalid_capacity_params 被拒（按 A 提交后的 merged 现状）。
    expect((resultA as CapacityConfigRecord).activeTarget).toBe(2);
    expect(errorB[0]).toBe('err');
    expect(errorB[1]).toMatchObject({ code: 'invalid_capacity_params', statusCode: 400 });

    // 临界区不重叠：全序列恰好两次 FOR UPDATE 读，第二次（B）必须晚于第一次 COMMIT（A）。
    const summary = summarize(events);
    const forUpdateIdxs = summary
      .map((entry, idx) => (/FOR UPDATE/i.test(entry) ? idx : -1))
      .filter((idx) => idx >= 0);
    expect(forUpdateIdxs).toHaveLength(2);
    const aCommitIdx = summary.findIndex((entry) => entry.includes('COMMIT'));
    expect(aCommitIdx).toBeGreaterThanOrEqual(0);
    expect(forUpdateIdxs[1]).toBeGreaterThan(aCommitIdx);

    // B 零写入：只有 A 的 upsert，且 B 以 ROLLBACK 收场。
    const puts = summary.filter((entry) => entry.includes('INSERT INTO capacity_config'));
    expect(puts).toHaveLength(1);
    expect(summary.some((entry) => entry.startsWith('c1:') && entry.includes('ROLLBACK'))).toBe(true);
  });

  it('多次重复运行不出现偶发时序失败（task 1.3 稳定性要求）', async () => {
    for (let round = 0; round < 5; round += 1) {
      const afterARow = makeConfigRow({ active_target: 2, max_active_identities: 2, version: 2 });
      const { pool, events } = makeScriptedPool({
        initialRow: makeConfigRow({ max_active_identities: 5 }),
        putReturnRow: afterARow,
      });
      const service = new CapacityControlService({
        pool,
        config: new CapacityConfigRepository(pool),
        drains: { countCompletedIdentitySince: async () => 0 },
      });

      const outcomes = await Promise.allSettled([
        service.updateConfig(ACTOR, { maxActiveIdentities: 2, activeTarget: 2, reason: 'a' }, CTX),
        service.updateConfig(ACTOR, { activeTarget: 3, reason: 'b' }, CTX),
      ]);

      expect(outcomes[0]?.status).toBe('fulfilled');
      expect(outcomes[1]?.status).toBe('rejected');
      const summary = summarize(events);
      const commitCount = summary.filter((entry) => entry.includes('COMMIT')).length;
      expect(commitCount).toBe(1);
    }
  });
});
