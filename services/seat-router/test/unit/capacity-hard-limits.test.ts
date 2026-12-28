import type { Pool } from 'pg';
import { describe, expect, it } from 'vitest';

import { CapacityConfigRepository } from '../../src/capacity/capacity-config-repository.js';
import { CapacityDrainRepository } from '../../src/capacity/capacity-drain-repository.js';
import { CapacityControlService, type CapacityTurnoverView } from '../../src/capacity/capacity-routes.js';
import { podScaleEventBodySchema } from '../../src/capacity/capacity-schemas.js';
import type { QueryRunner } from '../../src/db/client.js';

/**
 * 硬上限裁决落地单元测试（complete-capacity-runtime tasks 4.1-4.4，design D6）。
 *
 * 不连真实 PG：仓库级用假 QueryRunner 捕获 SQL；服务级用脚本化假 Pool（无锁门闩，
 * 并发语义归 capacity-config-lock.test.ts）驱动事务。覆盖：
 * - countCompletedIdentitySince 的 SQL 口径与字符串计数转 number（4.3）；
 * - updateConfig 触及 maxTotalSlots 时对已声明槽位总和的收紧守卫（4.1）；
 * - submitPodScaleEvent 的 slots 投影校验与 advisory 兼容行为（4.2）；
 * - evaluateTurnover / turnoverLimitWarnings 的评估块与投影警告（4.3/4.4）；
 * - podScaleEventBodySchema 的 slots 形状域。
 */

/** 固定基准毫秒；时间不参与断言语义。 */
const T0 = 1_700_000_000_000;

const ACTOR = { actor: 'admin-alice', actorRole: 'admin' as const };
const CTX = { sourceIp: '10.0.0.8', correlationId: 'corr-hard-limits' };

/** 构造一行完整合法的 capacity_config 行（pg 形态：int8 列为字符串）。 */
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

const AUDIT_ROW = {
  audit_id: '1',
  actor: 'admin-alice',
  actor_role: 'admin',
  action: 'capacity.pod_scale_request',
  caller_id: null,
  key_id: null,
  correlation_id: 'corr-hard-limits',
  source_ip: '10.0.0.8',
  before_data: null,
  after_data: null,
  created_at: new Date(T0),
};

const RECEIPT_ROW = {
  event_id: '11',
  ts: new Date(T0),
  identity_id: null,
  caller_id: null,
  kind: 'pod_scale_requested',
  reason: 'scale out pod-b',
  correlation_id: null,
  actor: 'admin-alice',
  source_ip: null,
  before_state: null,
  after_state: null,
  details: {},
};

interface RecordedQuery {
  sql: string;
  params?: unknown[];
}

/**
 * 脚本化假 pool（connect 出单客户端 + 池级 query 双通道）：
 * - SELECT ... FOR UPDATE / SELECT FROM capacity_config → 当前已提交配置行；
 * - currval 回执 SELECT → 固定 RECEIPT_ROW；
 * - INSERT INTO capacity_config → putReturnRow；INSERT INTO admin_audit → 固定审计行；
 * - COMMIT 后配置行切换为 putReturnRow；其余（BEGIN/ROLLBACK/事件 INSERT）返回空。
 */
function makeScriptedPool(options: {
  configRow: Record<string, unknown> | null;
  putReturnRow?: Record<string, unknown>;
}) {
  const queries: RecordedQuery[] = [];
  let committedRow = options.configRow;
  const dispatch = async (sql: string, params?: unknown[]) => {
    queries.push({ sql, params });
    if (/FOR UPDATE/i.test(sql) || /FROM capacity_config/i.test(sql)) {
      return { rows: committedRow === null ? [] : [committedRow], rowCount: committedRow === null ? 0 : 1 };
    }
    if (/currval/.test(sql)) {
      return { rows: [RECEIPT_ROW], rowCount: 1 };
    }
    if (/^COMMIT$/.test(sql.trim())) {
      if (options.putReturnRow !== undefined) committedRow = options.putReturnRow;
      return { rows: [], rowCount: 0 };
    }
    if (/INSERT INTO capacity_config/.test(sql)) {
      return { rows: [options.putReturnRow ?? committedRow ?? makeConfigRow()], rowCount: 1 };
    }
    if (/INSERT INTO admin_audit/.test(sql)) {
      return { rows: [AUDIT_ROW], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  };
  const client = { query: dispatch, release: () => undefined };
  const pool = { connect: async () => client, query: dispatch } as unknown as Pool;
  return { pool, queries };
}

function makeService(
  pool: Pool,
  options: { declaredSlotTotal?: () => Promise<number>; turns?: () => number } = {}
): CapacityControlService {
  return new CapacityControlService({
    pool,
    config: new CapacityConfigRepository(pool),
    drains: { countCompletedIdentitySince: async () => options.turns?.() ?? 0 },
    ...(options.declaredSlotTotal !== undefined ? { declaredSlotTotal: options.declaredSlotTotal } : {}),
  });
}

// ---- 仓库级：countCompletedIdentitySince（tasks 4.3） ----

describe('CapacityDrainRepository.countCompletedIdentitySince', () => {
  it('SQL 口径固定 scope=identity + status=completed + finished_at 窗口；字符串计数转 number', async () => {
    const queries: RecordedQuery[] = [];
    const runner: QueryRunner = {
      query: async (sql: string, params?: unknown[]) => {
        queries.push({ sql, params });
        return { rows: [{ count: '4' }], rowCount: 1 } as never;
      },
    } as unknown as QueryRunner;

    const since = new Date(T0 - 3_600_000);
    const count = await new CapacityDrainRepository(runner).countCompletedIdentitySince(since);

    expect(count).toBe(4);
    expect(queries).toHaveLength(1);
    const sql = queries[0]?.sql ?? '';
    expect(sql).toContain("scope = 'identity'");
    expect(sql).toContain("status = 'completed'");
    expect(sql).toContain('finished_at >= $1');
    expect(queries[0]?.params?.[0]).toBe(since);
  });
});

// ---- 服务级：updateConfig 的 max_total_slots 收紧守卫（tasks 4.1） ----

describe('updateConfig max_total_slots 收紧守卫（tasks 4.1）', () => {
  it('patch 把上限收紧到已声明槽位总和之下 → 400 invalid_capacity_params，ROLLBACK 零写入', async () => {
    const { pool, queries } = makeScriptedPool({ configRow: makeConfigRow({ max_total_slots: 8 }) });
    const service = makeService(pool, { declaredSlotTotal: async () => 4 });

    const error = await service
      .updateConfig(ACTOR, { maxTotalSlots: 3, reason: 'tighten' }, CTX)
      .catch((e: unknown) => e as { code: string; statusCode: number; message: string });

    expect(error).toMatchObject({ code: 'invalid_capacity_params', statusCode: 400 });
    // reason 含上限名与观测/上限值（槽位总和 4、目标上限 3）。
    expect((error as { message: string }).message).toContain('max_total_slots');
    expect((error as { message: string }).message).toContain('4');
    expect((error as { message: string }).message).toContain('3');
    expect(queries.some((q) => q.sql.includes('ROLLBACK'))).toBe(true);
    expect(queries.some((q) => q.sql.includes('INSERT INTO capacity_config'))).toBe(false);
  });

  it('上限等于已声明槽位总和放行（等号语义）；下调但不越槽位同样放行', async () => {
    const putRow = makeConfigRow({ max_total_slots: 4, version: 2 });
    const { pool, queries } = makeScriptedPool({ configRow: makeConfigRow(), putReturnRow: putRow });
    const service = makeService(pool, { declaredSlotTotal: async () => 4 });

    const record = await service.updateConfig(ACTOR, { maxTotalSlots: 4, reason: 'equal' }, CTX);
    expect(record.maxTotalSlots).toBe(4);

    const putRow6 = makeConfigRow({ max_total_slots: 6, version: 3 });
    const { pool: pool2 } = makeScriptedPool({ configRow: makeConfigRow(), putReturnRow: putRow6 });
    const service2 = makeService(pool2, { declaredSlotTotal: async () => 4 });
    const record2 = await service2.updateConfig(ACTOR, { maxTotalSlots: 6, reason: 'lower' }, CTX);
    expect(record2.maxTotalSlots).toBe(6);

    expect(queries.some((q) => q.sql.includes('COMMIT'))).toBe(true);
  });

  it('patch 未触及 maxTotalSlots 时不拦（存量上限低于槽位总和也放行）', async () => {
    const { pool, queries } = makeScriptedPool({
      configRow: makeConfigRow({ max_total_slots: 3 }),
      putReturnRow: makeConfigRow({ max_total_slots: 3, active_target: 1, version: 2 }),
    });
    const service = makeService(pool, { declaredSlotTotal: async () => 4 });

    const record = await service.updateConfig(ACTOR, { activeTarget: 1, reason: 'raise-target' }, CTX);

    expect(record.activeTarget).toBe(1);
    expect(queries.some((q) => q.sql.includes('COMMIT'))).toBe(true);
  });
});

// ---- 服务级：submitPodScaleEvent 的 slots 投影校验（tasks 4.2） ----

describe('submitPodScaleEvent slots 投影校验（tasks 4.2）', () => {
  it('config 存在且「槽位总和 + slots」越上限 → 400，零事件/审计写入（ROLLBACK）', async () => {
    const { pool, queries } = makeScriptedPool({ configRow: makeConfigRow({ max_total_slots: 8 }) });
    const service = makeService(pool, { declaredSlotTotal: async () => 4 });

    const error = await service
      .submitPodScaleEvent(ACTOR, { reason: 'scale out', slots: 5 }, CTX)
      .catch((e: unknown) => e as { code: string; statusCode: number; message: string });

    expect(error).toMatchObject({ code: 'invalid_capacity_params', statusCode: 400 });
    expect((error as { message: string }).message).toContain('max_total_slots');
    expect((error as { message: string }).message).toContain('9');
    expect(queries.some((q) => q.sql.includes('ROLLBACK'))).toBe(true);
    expect(queries.some((q) => q.sql.includes('INSERT INTO scheduling_events'))).toBe(false);
    expect(queries.some((q) => q.sql.includes('INSERT INTO admin_audit'))).toBe(false);
  });

  it('投影内成功：事件与审计落库，slots 进事件 details（追加独立键）', async () => {
    const { pool, queries } = makeScriptedPool({ configRow: makeConfigRow({ max_total_slots: 8 }) });
    const service = makeService(pool, { declaredSlotTotal: async () => 4 });

    const event = await service.submitPodScaleEvent(ACTOR, { reason: 'scale out', slots: 3 }, CTX);

    expect(event.kind).toBe('pod_scale_requested');
    expect(queries.some((q) => q.sql.includes('COMMIT'))).toBe(true);
    const eventInsert = queries.find((q) => q.sql.includes('INSERT INTO scheduling_events'));
    expect(eventInsert).toBeDefined();
    expect(JSON.stringify(eventInsert?.params)).toContain('"slots":3');
    const auditInsert = queries.find((q) => q.sql.includes('INSERT INTO admin_audit'));
    expect(JSON.stringify(auditInsert?.params)).toContain('"slots":3');
  });

  it('无 config 行跳过强制（默认 0 配置下维持 advisory 留痕）；不提供 slots 维持既有行为', async () => {
    const { pool } = makeScriptedPool({ configRow: null });
    const service = makeService(pool, { declaredSlotTotal: async () => 4 });

    const event = await service.submitPodScaleEvent(ACTOR, { reason: 'scale out', slots: 99 }, CTX);
    expect(event.kind).toBe('pod_scale_requested');

    const tight = makeScriptedPool({ configRow: makeConfigRow({ max_total_slots: 0 }) });
    const event2 = await makeService(tight.pool, { declaredSlotTotal: async () => 4 }).submitPodScaleEvent(
      ACTOR,
      { reason: 'scale out' },
      CTX
    );
    expect(event2.kind).toBe('pod_scale_requested');
    const detailsParams = tight.queries.find((q) => q.sql.includes('INSERT INTO scheduling_events'));
    expect(JSON.stringify(detailsParams?.params)).not.toContain('slots');
  });
});

// ---- 服务级：turnover 评估块与投影警告（tasks 4.3 / 4.4） ----

describe('evaluateTurnover / turnoverLimitWarnings（tasks 4.3 / 4.4）', () => {
  it('config 无行：active_target/threshold 为 null，计数仍真实返回，enforced 恒 false', async () => {
    const { pool } = makeScriptedPool({ configRow: null });
    let turns = 2;
    const service = makeService(pool, { turns: () => turns });

    const view: CapacityTurnoverView = await service.evaluateTurnover(new Date(T0));

    expect(view).toEqual({
      turnsLastHour: 2,
      activeTarget: null,
      threshold: null,
      exceeded: true,
      enforced: false,
      basis: 'completed_identity_drains_1h',
    });
    // 计数窗口 = now - 1h：drains 假件直接回数，窗口语义由集成测试的真 PG 行钉住。
    turns = 0;
    await expect(service.evaluateTurnover(new Date(T0))).resolves.toMatchObject({
      turnsLastHour: 0,
      exceeded: false,
      enforced: false,
    });
  });

  it('config 有行：阈值按 active_target × percent 判定（等号放行，严格大于 exceeded）', async () => {
    const { pool } = makeScriptedPool({
      configRow: makeConfigRow({ active_target: 10, max_identity_turnover_percent: 20 }),
    });
    let turns = 2;
    const service = makeService(pool, { turns: () => turns });

    // 阈值 = 10 × 20% = 2：等号放行。
    await expect(service.evaluateTurnover(new Date(T0))).resolves.toMatchObject({
      turnsLastHour: 2,
      activeTarget: 10,
      threshold: 20,
      exceeded: false,
      enforced: false,
    });
    turns = 3;
    await expect(service.evaluateTurnover(new Date(T0))).resolves.toMatchObject({ exceeded: true });
  });

  it('警告：config 无行返回空数组；投影 turns+1 越阈值给一条 max_identity_turnover', async () => {
    const empty = makeScriptedPool({ configRow: null });
    await expect(
      makeService(empty.pool, { turns: () => 5 }).turnoverLimitWarnings(new Date(T0))
    ).resolves.toEqual([]);

    const { pool } = makeScriptedPool({
      configRow: makeConfigRow({ active_target: 10, max_identity_turnover_percent: 20 }),
    });
    let turns = 1;
    const service = makeService(pool, { turns: () => turns });

    // 投影 1+1=2 ≤ 阈值 2：无警告。
    await expect(service.turnoverLimitWarnings(new Date(T0))).resolves.toEqual([]);
    // 投影 2+1=3 > 阈值 2：一条非阻断警告。
    turns = 2;
    const warnings = await service.turnoverLimitWarnings(new Date(T0));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.code).toBe('max_identity_turnover');
    expect(warnings[0]?.reason).toContain('max_identity_turnover');
  });
});

// ---- 形状层：podScaleEventBodySchema 的 slots 域 ----

describe('podScaleEventBodySchema slots 形状', () => {
  it('slots 可选；正整数通过，0/负数/小数/非数字拒绝；未知键仍被 strictObject 拒绝', () => {
    expect(podScaleEventBodySchema.safeParse({ reason: 'r' }).success).toBe(true);
    expect(podScaleEventBodySchema.safeParse({ reason: 'r', slots: 3 }).success).toBe(true);
    expect(podScaleEventBodySchema.safeParse({ reason: 'r', slots: 0 }).success).toBe(false);
    expect(podScaleEventBodySchema.safeParse({ reason: 'r', slots: -1 }).success).toBe(false);
    expect(podScaleEventBodySchema.safeParse({ reason: 'r', slots: 2.5 }).success).toBe(false);
    expect(podScaleEventBodySchema.safeParse({ reason: 'r', slots: '3' }).success).toBe(false);
    expect(podScaleEventBodySchema.safeParse({ reason: 'r', slots: 3, extra: 1 }).success).toBe(false);
  });
});
