import { describe, expect, it } from 'vitest';
import { type Pool } from 'pg';

import { type IdentityState } from '@jupiter/contracts';

import { type AuditAppendInput, type AuditRecord, type AuditRepository } from '../../src/audit/audit-repository.js';
import {
  type CapacityDrainCreateInput,
  type CapacityDrainRecord,
  type CapacityDrainRepository,
} from '../../src/capacity/capacity-drain-repository.js';
import { CapacityEventRepository } from '../../src/capacity/capacity-event-repository.js';
import { type StickyCapacitySource } from '../../src/capacity/capacity-snapshot-service.js';
import { type DrainTxRepositories, CapacityDrainService, evaluateDrainEligibility } from '../../src/capacity/drain-service.js';
import { DRAIN_EXCLUSION_REASON, DrainExclusionSelector } from '../../src/capacity/drain-gate.js';
import { type QueryRunner } from '../../src/db/client.js';
import { AppError } from '../../src/errors.js';
import { CANDIDATE_EXCLUSION_REASONS, type CandidateSelectOutput } from '../../src/scheduling/candidate-selector.js';
import {
  type IdentityRepository,
  type PoolIdentityPatch,
  type PoolIdentityRecord,
} from '../../src/scheduling/identity-repository.js';
import { type IdentityStateEntry, type IdentityStateStore } from '../../src/scheduling/identity-state-store.js';
import { type SchedulingEventInput, type SchedulingEventRepository } from '../../src/scheduling/scheduling-event-repository.js';

/**
 * CapacityDrainService / DrainExclusionSelector 单元测试（add-capacity-control brief Task 5）。
 *
 * 全部用假仓库与假 store（不连真实 PG/Redis），只验证排空域的编排语义：
 * - 资格判定（spec：身份仍有粘滞绑定不退出、有在途回合不退出、tosFrozen/认证隔离态不退出）。
 * - 事务编排（业务行+审计行+事件行同事务；Redis frozen 写在 COMMIT 之后）。
 * - Pod 排空（spec：超时只报告不强杀——timeout 只落事件+审计+清单，不写任何身份与 Redis 状态）。
 * - 排空候选过滤包装器（draining 身份从 candidates 移除进 excluded，reason='draining'）。
 *
 * 事务断言方式：注入 txFactory 返回与构造依赖同一套假仓库（生产缺省在事务客户端上重建
 * 真实仓库），假 pool 记录 BEGIN/COMMIT/ROLLBACK；timeline 数组按发生顺序记录关键写操作，
 * 用于断言「Redis setState 在 COMMIT 之后」。
 */

/** 固定基准毫秒：全部时间断言基于它，不依赖 Date.now。 */
const T0 = 1_700_000_000_000;

/** 管理操作者与审计上下文（与既有管理 API 测试同风格）。 */
const ACTOR = { actor: 'ops-alice', actorRole: 'ops' as const };
const CTX = { sourceIp: '10.0.0.8', correlationId: 'corr-drain-1' };

/** 构造一条完整合法的 PG 身份记录（缺省全干净：enabled、无冻结、无冷却、无配额尽）。 */
function makeRecord(identityId: string, overrides: Partial<PoolIdentityRecord> = {}): PoolIdentityRecord {
  return {
    identityId,
    channel: 'channel1',
    projectRef: 'proj-x',
    credentialRef: 'cred-x',
    allowedModels: ['model-a'],
    maxConcurrency: 2,
    enabled: true,
    tosFrozen: false,
    cooldownUntil: null,
    quotaExhausted: false,
    notes: null,
    createdAt: new Date(T0),
    updatedAt: new Date(T0),
    ...overrides,
  };
}

/** 构造一条 Redis 状态条目（缺省挂在 pod-a、代次 1）。 */
function makeState(state: IdentityState, overrides: Partial<IdentityStateEntry> = {}): IdentityStateEntry {
  return { state, pod: 'pod-a', generation: 1, updatedAtMs: T0, ...overrides };
}

/**
 * 假 capacity_drains 仓库：内存 Map，语义对齐仓库层（finish/cancel 只终结 draining 行）；
 * rows() 供副作用断言。onCancelRace 模拟「条件 UPDATE 落败」竞态：cancel 执行前回调里
 * 直接改写记录（并发对手收尾/取消），随后 cancel 因 status 已非 draining 返回 null。
 */
function makeFakeDrains(
  timeline: string[],
  options: {
    onCancelRace?: (records: Map<number, CapacityDrainRecord>) => void;
    createUniqueViolationOn?: (input: CapacityDrainCreateInput) => boolean;
  } = {}
): CapacityDrainRepository & { rows(): CapacityDrainRecord[] } {
  const records = new Map<number, CapacityDrainRecord>();
  let nextId = 1;
  const repo = {
    async create(input: CapacityDrainCreateInput): Promise<CapacityDrainRecord> {
      timeline.push(`drains.create:${input.scope}:${input.targetId}`);
      const violatedConstraint = options.createUniqueViolationOn?.(input);
      if (violatedConstraint) {
        // pg DatabaseError 的最小形态：service 只读 code 与 constraint 两个字段。
        throw Object.assign(
          new Error(`duplicate key value violates unique constraint "${violatedConstraint}"`),
          { code: '23505', constraint: violatedConstraint }
        );
      }
      const record: CapacityDrainRecord = {
        drainId: nextId++,
        scope: input.scope,
        targetId: input.targetId,
        reason: input.reason,
        requestedBy: input.requestedBy,
        requestedAt: new Date(T0),
        deadlineAt: input.deadlineAt,
        finishedAt: null,
        status: 'draining',
      };
      records.set(record.drainId, record);
      return { ...record };
    },
    async findById(drainId: number): Promise<CapacityDrainRecord | null> {
      const record = records.get(drainId);
      return record ? { ...record } : null;
    },
    async list(): Promise<CapacityDrainRecord[]> {
      return [...records.values()].sort((a, b) => a.drainId - b.drainId).map((record) => ({ ...record }));
    },
    async findActiveByTarget(scope: 'identity' | 'pod', targetId: string): Promise<CapacityDrainRecord | null> {
      const active = [...records.values()]
        .filter((record) => record.scope === scope && record.targetId === targetId && record.status === 'draining')
        .sort((a, b) => a.drainId - b.drainId)[0];
      return active ? { ...active } : null;
    },
    async cancel(drainId: number, finishedAt: Date): Promise<CapacityDrainRecord | null> {
      timeline.push(`drains.cancel:${drainId}`);
      options.onCancelRace?.(records);
      const record = records.get(drainId);
      if (!record || record.status !== 'draining') return null;
      record.status = 'cancelled';
      record.finishedAt = finishedAt;
      return { ...record };
    },
    async finish(
      drainId: number,
      status: 'completed' | 'timeout',
      finishedAt: Date
    ): Promise<CapacityDrainRecord | null> {
      timeline.push(`drains.finish:${drainId}:${status}`);
      const record = records.get(drainId);
      if (!record || record.status !== 'draining') return null;
      record.status = status;
      record.finishedAt = finishedAt;
      return { ...record };
    },
    rows(): CapacityDrainRecord[] {
      return [...records.values()].sort((a, b) => a.drainId - b.drainId);
    },
  };
  return repo as unknown as CapacityDrainRepository & { rows(): CapacityDrainRecord[] };
}

/** 假 pool_identities 仓库（最小结构面）：findById/update/list 共享同一份内存记录。 */
function makeFakeIdentities(records: PoolIdentityRecord[], timeline: string[]) {
  const byId = new Map(records.map((record) => [record.identityId, record]));
  const updates: Array<{ identityId: string; patch: PoolIdentityPatch }> = [];
  const repo: Pick<IdentityRepository, 'findById' | 'update' | 'list'> = {
    findById: async (identityId: string) => byId.get(identityId) ?? null,
    update: async (identityId: string, patch: PoolIdentityPatch) => {
      timeline.push(`identities.update:${identityId}`);
      updates.push({ identityId, patch });
      const current = byId.get(identityId);
      if (!current) return null;
      const next: PoolIdentityRecord = { ...current, ...patch };
      byId.set(identityId, next);
      return next;
    },
    list: async () => [...byId.values()],
  };
  return { repo, updates, byId };
}

/** 假 Redis 状态存储（最小结构面）：状态条目与在途租约计数用 Map 注入，setState 记录写入口径。 */
function makeFakeStore(
  states: Map<string, IdentityStateEntry | null>,
  inflight: Map<string, number>,
  timeline: string[]
) {
  const sets: Array<{ identityId: string; entry: IdentityStateEntry }> = [];
  const store: Pick<IdentityStateStore, 'getState' | 'countInflight' | 'setState'> = {
    getState: async (identityId: string) => states.get(identityId) ?? null,
    countInflight: async (identityId: string) => inflight.get(identityId) ?? 0,
    setState: async (identityId: string, entry: IdentityStateEntry) => {
      timeline.push(`store.setState:${identityId}:${entry.state}`);
      sets.push({ identityId, entry });
      states.set(identityId, entry);
    },
  };
  return { store, sets };
}

/** 假 scheduling_events 追加器：只记录 append 输入。 */
function makeFakeEvents(timeline: string[]) {
  const appends: SchedulingEventInput[] = [];
  const schedulingEvents: Pick<SchedulingEventRepository, 'append'> = {
    append: async (input: SchedulingEventInput) => {
      timeline.push(`events.append:${input.kind}`);
      appends.push(input);
    },
  };
  return { schedulingEvents, appends };
}

/** 假 admin_audit 追加器：append 的返回值对齐 AuditRecord 形状。 */
function makeFakeAudit(timeline: string[]) {
  const appends: AuditAppendInput[] = [];
  const audit: Pick<AuditRepository, 'append'> = {
    append: async (input: AuditAppendInput): Promise<AuditRecord> => {
      timeline.push(`audit.append:${input.action}`);
      appends.push(input);
      return {
        auditId: String(appends.length),
        actor: input.actor,
        actorRole: input.actorRole,
        action: input.action,
        callerId: input.callerId ?? null,
        keyId: input.keyId ?? null,
        correlationId: input.correlationId ?? null,
        sourceIp: input.sourceIp ?? null,
        beforeData: input.beforeData ?? null,
        afterData: input.afterData ?? null,
        createdAt: new Date(T0),
      };
    },
  };
  return { audit, appends };
}

/** 假 pool：connect 返回只记录 SQL 文本的假客户端（BEGIN/COMMIT/ROLLBACK 走 timeline）。 */
function makeFakePool(timeline: string[]) {
  const statements: string[] = [];
  const client = {
    query: async (sql: string) => {
      statements.push(sql);
      timeline.push(`tx:${sql}`);
      return { rows: [], rowCount: 0 };
    },
    release: () => undefined,
  };
  const pool = { connect: async () => client } as unknown as Pool;
  return { pool, statements };
}

interface Harness {
  service: CapacityDrainService;
  /** 关键写操作按发生顺序的时间线（断言 Redis 写在 COMMIT 之后）。 */
  timeline: string[];
  drains: { rows(): CapacityDrainRecord[] };
  identities: { updates: Array<{ identityId: string; patch: PoolIdentityPatch }>; byId: Map<string, PoolIdentityRecord> };
  /** 提交后 Redis setState 的全部写入。 */
  sets: Array<{ identityId: string; entry: IdentityStateEntry }>;
  states: Map<string, IdentityStateEntry | null>;
  inflight: Map<string, number>;
  sticky: Map<string, number>;
  events: SchedulingEventInput[];
  audits: AuditAppendInput[];
  statements: string[];
}

/** 组装完整假依赖：缺省零状态、时钟固定 T0；txFactory 与构造依赖共享同一套假仓库。 */
function makeHarness(
  input: {
    records?: PoolIdentityRecord[];
    states?: Map<string, IdentityStateEntry | null>;
    inflight?: Map<string, number>;
    sticky?: Map<string, number>;
    nowMs?: () => number;
    /** cancel 执行前的竞态注入（并发对手收尾/取消），详见 makeFakeDrains。 */
    drainRaceHook?: (records: Map<number, CapacityDrainRecord>) => void;
    /** create 注入 pg 唯一冲突（返回约束名；返回 false 不注入），详见 makeFakeDrains。 */
    createUniqueViolationOn?: (input: CapacityDrainCreateInput) => string | false;
  } = {}
): Harness {
  const timeline: string[] = [];
  const drainsRepo = makeFakeDrains(timeline, {
    onCancelRace: input.drainRaceHook,
    createUniqueViolationOn: input.createUniqueViolationOn,
  });
  const identities = makeFakeIdentities(input.records ?? [], timeline);
  const states = input.states ?? new Map<string, IdentityStateEntry | null>();
  const inflight = input.inflight ?? new Map<string, number>();
  const { store, sets } = makeFakeStore(states, inflight, timeline);
  const sticky = input.sticky ?? new Map<string, number>();
  const { schedulingEvents, appends: events } = makeFakeEvents(timeline);
  const { audit, appends: audits } = makeFakeAudit(timeline);
  const { pool, statements } = makeFakePool(timeline);

  const service = new CapacityDrainService({
    pool,
    drains: drainsRepo,
    identities: identities.repo,
    store,
    sticky: { bindingsByIdentity: async () => new Map(sticky) } satisfies StickyCapacitySource,
    // 本测试不触达 events 读面（CapacityEventRepository 只读），给一个空查询桩即可。
    events: new CapacityEventRepository({ query: async () => ({ rows: [], rowCount: 0 }) } as unknown as QueryRunner),
    schedulingEvents,
    audit,
    txFactory: (): DrainTxRepositories => ({
      drains: drainsRepo,
      identities: identities.repo,
      events: schedulingEvents,
      audit,
    }),
    nowMs: input.nowMs ?? (() => T0),
  });

  return {
    service,
    timeline,
    drains: drainsRepo,
    identities,
    sets,
    states,
    inflight,
    sticky,
    events,
    audits,
    statements,
  };
}

describe('evaluateDrainEligibility（资格语义）', () => {
  it('全干净（无在途、无粘滞、未冻结、enabled 且非 frozen）→ canExitNow=true', () => {
    const result = evaluateDrainEligibility(makeRecord('agy-ok'), makeState('warm_idle'), 0, 0);
    expect(result).toEqual({
      hasInflight: false,
      hasUnexpiredSticky: false,
      tosFrozen: false,
      authIsolated: false,
      canExitNow: true,
    });
  });

  it('spec 钉死：身份仍有粘滞绑定不退出 — inflight=0 但 sticky=1 → canExitNow=false', () => {
    const result = evaluateDrainEligibility(makeRecord('agy-sticky'), makeState('warm_idle'), 0, 1);
    expect(result.canExitNow).toBe(false);
    expect(result.hasUnexpiredSticky).toBe(true);
    expect(result.hasInflight).toBe(false);
  });

  it('有在途回合不退出 — inflight=1 → canExitNow=false 且 hasInflight=true', () => {
    const result = evaluateDrainEligibility(makeRecord('agy-busy'), makeState('busy'), 1, 0);
    expect(result.canExitNow).toBe(false);
    expect(result.hasInflight).toBe(true);
  });

  it('tosFrozen=true 不退出', () => {
    const result = evaluateDrainEligibility(makeRecord('agy-tos', { tosFrozen: true }), makeState('warm_idle'), 0, 0);
    expect(result.canExitNow).toBe(false);
    expect(result.tosFrozen).toBe(true);
  });

  it('裁定：state=frozen 或 enabled=false 均视为认证隔离态（authIsolated），不可排空退出', () => {
    const frozen = evaluateDrainEligibility(makeRecord('agy-frozen'), makeState('frozen'), 0, 0);
    expect(frozen.authIsolated).toBe(true);
    expect(frozen.canExitNow).toBe(false);
    const disabled = evaluateDrainEligibility(makeRecord('agy-off', { enabled: false }), null, 0, 0);
    expect(disabled.authIsolated).toBe(true);
    expect(disabled.canExitNow).toBe(false);
  });
});

describe('requestIdentityDrain', () => {
  it('身份不存在 → 404 identity_not_found，不落 drain 行、无审计无事件，事务 ROLLBACK', async () => {
    const h = makeHarness();
    await expect(h.service.requestIdentityDrain(ACTOR, { identityId: 'nope', reason: 'shrink' }, CTX)).rejects.toBeInstanceOf(
      AppError
    );
    await expect(h.service.requestIdentityDrain(ACTOR, { identityId: 'nope', reason: 'shrink' }, CTX)).rejects.toMatchObject({
      code: 'identity_not_found',
      statusCode: 404,
    });
    expect(h.drains.rows()).toHaveLength(0);
    expect(h.audits).toHaveLength(0);
    expect(h.events).toHaveLength(0);
    expect(h.statements).toContain('ROLLBACK');
    expect(h.statements).not.toContain('COMMIT');
  });

  it('可立即退出：completed + identities.update(enabled=false) + 审计一条 + drain_requested/drain_finished 各一条 + 提交后 Redis frozen', async () => {
    const h = makeHarness({
      records: [makeRecord('agy-ok')],
      states: new Map([['agy-ok', makeState('warm_idle', { generation: 3 })]]),
    });

    const record = await h.service.requestIdentityDrain(ACTOR, { identityId: 'agy-ok', reason: 'shrink' }, CTX);

    expect(record.scope).toBe('identity');
    expect(record.targetId).toBe('agy-ok');
    expect(record.status).toBe('completed');
    expect(record.finishedAt).toEqual(new Date(T0));
    // 同事务的身份下线：patch 恰为 enabled=false。
    expect(h.identities.updates).toEqual([{ identityId: 'agy-ok', patch: { enabled: false } }]);
    // 审计一条，details 只放 identityId/计数/前后状态（无秘密）。
    expect(h.audits).toHaveLength(1);
    expect(h.audits[0]!.action).toBe('capacity.drain');
    expect(h.audits[0]!.actor).toBe('ops-alice');
    expect(h.audits[0]!.actorRole).toBe('ops');
    expect(h.audits[0]!.correlationId).toBe('corr-drain-1');
    expect(h.audits[0]!.afterData).toMatchObject({
      drainId: record.drainId,
      scope: 'identity',
      identityId: 'agy-ok',
      status: 'completed',
      inflight: 0,
      stickyCount: 0,
      enabledAfter: false,
    });
    // 两种事件各一条：requested 在前、finished 在后。
    expect(h.events.map((event) => event.kind)).toEqual(['drain_requested', 'drain_finished']);
    expect(h.events[0]!.identityId).toBe('agy-ok');
    expect(h.events[0]!.afterState).toBe('draining');
    expect(h.events[1]!.beforeState).toBe('draining');
    expect(h.events[1]!.afterState).toBe('completed');
    // 提交后 Redis：frozen、pod 清空、代次在现值（3）之上 +1，且写在 COMMIT 之后。
    expect(h.sets).toEqual([
      { identityId: 'agy-ok', entry: { state: 'frozen', pod: null, generation: 4, updatedAtMs: T0 } },
    ]);
    const commitIndex = h.timeline.indexOf('tx:COMMIT');
    expect(commitIndex).toBeGreaterThanOrEqual(0);
    expect(h.timeline.indexOf('store.setState:agy-ok:frozen')).toBeGreaterThan(commitIndex);
    expect(h.statements).toContain('BEGIN');
    expect(h.statements).toContain('COMMIT');
    expect(h.statements).not.toContain('ROLLBACK');
  });

  it('spec 场景①（服务面）：仍有粘滞绑定 → status=draining 等待，enabled 不变，无 Redis 写', async () => {
    const h = makeHarness({
      records: [makeRecord('agy-sticky')],
      states: new Map([['agy-sticky', makeState('warm_idle')]]),
      sticky: new Map([['agy-sticky', 1]]),
    });

    const record = await h.service.requestIdentityDrain(ACTOR, { identityId: 'agy-sticky', reason: 'shrink' }, CTX);

    expect(record.status).toBe('draining');
    expect(record.finishedAt).toBeNull();
    // 等待路径不下线身份（Task 6 包装器挡新会话），也不写 Redis。
    expect(h.identities.updates).toHaveLength(0);
    expect(h.sets).toHaveLength(0);
    // 只有 drain_requested 一种事件；审计记录等待原因（粘滞计数）。
    expect(h.events.map((event) => event.kind)).toEqual(['drain_requested']);
    expect(h.events[0]!.afterState).toBe('draining');
    expect(h.audits).toHaveLength(1);
    expect(h.audits[0]!.afterData).toMatchObject({
      scope: 'identity',
      identityId: 'agy-sticky',
      status: 'draining',
      inflight: 0,
      stickyCount: 1,
    });
    expect(h.statements).toContain('COMMIT');
  });
});

describe('evaluateIdentityDrain（惰性求值）', () => {
  it('spec 场景①钉死：粘滞仍在 → 原样 draining（零写入）；绑定过期后再 evaluate → completed 收尾', async () => {
    const sticky = new Map([['agy-sticky', 1]]);
    const h = makeHarness({
      records: [makeRecord('agy-sticky')],
      states: new Map([['agy-sticky', makeState('warm_idle', { pod: 'pod-a' })]]),
      sticky,
    });

    const requested = await h.service.requestIdentityDrain(ACTOR, { identityId: 'agy-sticky', reason: 'shrink' }, CTX);
    expect(requested.status).toBe('draining');

    // 第一次惰性求值：条件未满足 → 原样返回，不 completed、零写入。
    const first = await h.service.evaluateIdentityDrain(requested.drainId);
    expect(first.status).toBe('draining');
    expect(first.finishedAt).toBeNull();
    expect(h.identities.updates).toHaveLength(0);
    expect(h.sets).toHaveLength(0);
    expect(h.events.map((event) => event.kind)).toEqual(['drain_requested']);

    // 绑定过期（SCAN 不再返回该身份）：条件满足 → 同事务收尾。
    sticky.delete('agy-sticky');
    const finished = await h.service.evaluateIdentityDrain(requested.drainId);
    expect(finished.status).toBe('completed');
    expect(finished.finishedAt).toEqual(new Date(T0));
    expect(h.identities.updates).toEqual([{ identityId: 'agy-sticky', patch: { enabled: false } }]);
    expect(h.events.map((event) => event.kind)).toEqual(['drain_requested', 'drain_finished']);
    expect(h.events[1]!.afterState).toBe('completed');
    // 惰性求值无操作者上下文：审计 actor 取原请求者，role=system 标记系统收尾。
    expect(h.audits).toHaveLength(2);
    expect(h.audits[1]!.action).toBe('capacity.drain');
    expect(h.audits[1]!.actor).toBe('ops-alice');
    expect(h.audits[1]!.actorRole).toBe('system');
    expect(h.audits[1]!.afterData).toMatchObject({ status: 'completed', identityId: 'agy-sticky', stickyCount: 0 });
    // 提交后 Redis frozen：pod 清空、代次 +1、在 COMMIT 之后。
    expect(h.sets).toEqual([
      { identityId: 'agy-sticky', entry: { state: 'frozen', pod: null, generation: 2, updatedAtMs: T0 } },
    ]);
    const commitIndex = h.timeline.lastIndexOf('tx:COMMIT');
    expect(h.timeline.lastIndexOf('store.setState:agy-sticky:frozen')).toBeGreaterThan(commitIndex);
  });

  it('已 completed 的任务原样返回：不二次终结、不重复审计与事件', async () => {
    const h = makeHarness({ records: [makeRecord('agy-done')] });
    const requested = await h.service.requestIdentityDrain(ACTOR, { identityId: 'agy-done', reason: 'shrink' }, CTX);
    expect(requested.status).toBe('completed');

    const again = await h.service.evaluateIdentityDrain(requested.drainId);
    expect(again.status).toBe('completed');
    expect(h.audits).toHaveLength(1);
    expect(h.events.map((event) => event.kind)).toEqual(['drain_requested', 'drain_finished']);
    expect(h.sets).toHaveLength(1);
    expect(h.identities.updates).toHaveLength(1);
  });

  it('drain 不存在 → 404 drain_not_found；scope 不符（pod 任务传给身份求值）→ 400', async () => {
    const h = makeHarness({ records: [makeRecord('agy-x')], sticky: new Map([['agy-x', 1]]) });
    await expect(h.service.evaluateIdentityDrain(999)).rejects.toMatchObject({
      code: 'drain_not_found',
      statusCode: 404,
    });
    const podDrain = await h.service.requestPodDrain(ACTOR, { podId: 'pod-a', reason: 'r', timeoutMs: 60_000 }, CTX);
    await expect(h.service.evaluateIdentityDrain(podDrain.drainId)).rejects.toMatchObject({
      code: 'invalid_capacity_params',
      statusCode: 400,
    });
  });
});

describe('requestPodDrain', () => {
  it('deadline=now+timeoutMs；drain_requested 事件不带 identityId；审计一条', async () => {
    const h = makeHarness();

    const record = await h.service.requestPodDrain(ACTOR, { podId: 'pod-a.b', reason: 'decommission', timeoutMs: 90_000 }, CTX);

    expect(record.scope).toBe('pod');
    expect(record.targetId).toBe('pod-a.b');
    expect(record.status).toBe('draining');
    expect(record.deadlineAt).toEqual(new Date(T0 + 90_000));
    expect(h.events.map((event) => event.kind)).toEqual(['drain_requested']);
    expect(h.events[0]!.identityId).toBeUndefined();
    expect(h.events[0]!.afterState).toBe('draining');
    expect(h.events[0]!.details).toMatchObject({
      drainId: record.drainId,
      scope: 'pod',
      targetId: 'pod-a.b',
      timeoutMs: 90_000,
      deadlineAtMs: T0 + 90_000,
    });
    expect(h.audits).toHaveLength(1);
    expect(h.audits[0]!.action).toBe('capacity.drain');
    expect(h.audits[0]!.afterData).toMatchObject({ drainId: record.drainId, scope: 'pod', podId: 'pod-a.b', status: 'draining' });
    expect(h.statements).toContain('COMMIT');
  });

  it('非法 podId → 400 invalid_capacity_params，不落任何行', async () => {
    const h = makeHarness();
    for (const bad of ['', 'UPPER', 'pod_x', 'pod:1', 'a'.repeat(65)]) {
      await expect(
        h.service.requestPodDrain(ACTOR, { podId: bad, reason: 'r', timeoutMs: 60_000 }, CTX)
      ).rejects.toMatchObject({ code: 'invalid_capacity_params', statusCode: 400 });
    }
    expect(h.drains.rows()).toHaveLength(0);
    expect(h.audits).toHaveLength(0);
    expect(h.events).toHaveLength(0);
  });

  it('timeoutMs 非法（0/负数/非整数/NaN）→ 400', async () => {
    const h = makeHarness();
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      await expect(
        h.service.requestPodDrain(ACTOR, { podId: 'pod-a', reason: 'r', timeoutMs: bad }, CTX)
      ).rejects.toMatchObject({ code: 'invalid_capacity_params', statusCode: 400 });
    }
    expect(h.drains.rows()).toHaveLength(0);
  });

  it('reason 为空 → 400', async () => {
    const h = makeHarness();
    await expect(h.service.requestPodDrain(ACTOR, { podId: 'pod-a', reason: '', timeoutMs: 60_000 }, CTX)).rejects.toMatchObject({
      code: 'invalid_capacity_params',
      statusCode: 400,
    });
    await expect(h.service.requestIdentityDrain(ACTOR, { identityId: 'agy-a', reason: '' }, CTX)).rejects.toMatchObject({
      code: 'invalid_capacity_params',
      statusCode: 400,
    });
  });
});

describe('evaluatePodDrain', () => {
  it('无 pending → completed + drain_finished 事件 + 审计；不等待 deadline', async () => {
    const h = makeHarness({
      // pod-a 上没有任何身份状态；唯一身份挂在 pod-b。
      records: [makeRecord('agy-elsewhere')],
      states: new Map([['agy-elsewhere', makeState('busy', { pod: 'pod-b' })]]),
      inflight: new Map([['agy-elsewhere', 1]]),
    });
    const requested = await h.service.requestPodDrain(ACTOR, { podId: 'pod-a', reason: 'decommission', timeoutMs: 60_000 }, CTX);

    const result = await h.service.evaluatePodDrain(requested.drainId);

    expect(result.pending).toEqual([]);
    expect(result.drain.status).toBe('completed');
    expect(result.drain.finishedAt).toEqual(new Date(T0));
    expect(h.events.map((event) => event.kind)).toEqual(['drain_requested', 'drain_finished']);
    expect(h.events[1]!.details).toMatchObject({ drainId: requested.drainId, scope: 'pod', targetId: 'pod-a', pendingCount: 0 });
    expect(h.audits).toHaveLength(2);
    expect(h.audits[1]!.afterData).toMatchObject({ drainId: requested.drainId, scope: 'pod', podId: 'pod-a', status: 'completed', pendingCount: 0 });
    // 全空即完成：无身份被下线、无 Redis 写。
    expect(h.identities.updates).toHaveLength(0);
    expect(h.sets).toHaveLength(0);
  });

  it('spec 钉死：Pod 排空超时只报告不强杀 — timeout + drain_timeout 事件 + pending 清单，零身份写入零 Redis 写', async () => {
    let now = T0;
    const h = makeHarness({
      records: [makeRecord('agy-onpod'), makeRecord('agy-offpod')],
      states: new Map([
        ['agy-onpod', makeState('warm_idle', { pod: 'pod-a' })],
        ['agy-offpod', makeState('busy', { pod: 'pod-b' })],
      ]),
      inflight: new Map([
        ['agy-onpod', 1],
        ['agy-offpod', 5],
      ]),
      nowMs: () => now,
    });
    const requested = await h.service.requestPodDrain(ACTOR, { podId: 'pod-a', reason: 'decommission', timeoutMs: 1_000 }, CTX);
    expect(requested.deadlineAt).toEqual(new Date(T0 + 1_000));

    // 时钟推进越过 deadline：pod-a 仍有在途租约的身份。
    now = T0 + 2_000;
    const result = await h.service.evaluatePodDrain(requested.drainId);

    expect(result.drain.status).toBe('timeout');
    expect(result.drain.finishedAt).toEqual(new Date(T0 + 2_000));
    expect(result.pending).toEqual([{ identityId: 'agy-onpod', inflight: 1, stickyCount: 0 }]);
    // 只报告：drain_timeout 事件 + 审计；绝不强杀（不下线身份、不写 Redis 状态）。
    expect(h.events.map((event) => event.kind)).toEqual(['drain_requested', 'drain_timeout']);
    expect(h.events[1]!.beforeState).toBe('draining');
    expect(h.events[1]!.afterState).toBe('timeout');
    expect(h.events[1]!.details).toMatchObject({
      drainId: requested.drainId,
      scope: 'pod',
      targetId: 'pod-a',
      pendingCount: 1,
      pending: [{ identityId: 'agy-onpod', inflight: 1, stickyCount: 0 }],
    });
    expect(h.audits).toHaveLength(2);
    expect(h.audits[1]!.afterData).toMatchObject({
      drainId: requested.drainId,
      scope: 'pod',
      podId: 'pod-a',
      status: 'timeout',
      pendingCount: 1,
      pendingIdentityIds: ['agy-onpod'],
      deadlineAtMs: T0 + 1_000,
    });
    expect(h.identities.updates).toHaveLength(0);
    expect(h.sets).toHaveLength(0);
    expect(h.timeline.filter((entry) => entry.startsWith('identities.update'))).toEqual([]);
    expect(h.timeline.filter((entry) => entry.startsWith('store.setState'))).toEqual([]);
  });

  it('已 timeout 的任务再次 evaluate 原样返回：pending 空、不重复终结', async () => {
    let now = T0;
    const h = makeHarness({
      records: [makeRecord('agy-onpod')],
      states: new Map([['agy-onpod', makeState('warm_idle', { pod: 'pod-a' })]]),
      inflight: new Map([['agy-onpod', 1]]),
      nowMs: () => now,
    });
    const requested = await h.service.requestPodDrain(ACTOR, { podId: 'pod-a', reason: 'decommission', timeoutMs: 1_000 }, CTX);
    now = T0 + 2_000;
    await h.service.evaluatePodDrain(requested.drainId);

    const again = await h.service.evaluatePodDrain(requested.drainId);
    expect(again.drain.status).toBe('timeout');
    expect(again.pending).toEqual([]);
    expect(h.events.map((event) => event.kind)).toEqual(['drain_requested', 'drain_timeout']);
    expect(h.audits).toHaveLength(2);
  });

  it('未超时 + 有 pending → 保持 draining（busy-only 身份也算 pending）', async () => {
    const h = makeHarness({
      records: [makeRecord('agy-a'), makeRecord('agy-b'), makeRecord('agy-c')],
      states: new Map([
        ['agy-a', makeState('busy', { pod: 'pod-a' })],
        ['agy-b', makeState('warm_idle', { pod: 'pod-a' })],
        ['agy-c', makeState('warm_idle', { pod: 'pod-b' })],
      ]),
      inflight: new Map([
        ['agy-b', 2],
        ['agy-c', 5],
      ]),
    });
    const requested = await h.service.requestPodDrain(ACTOR, { podId: 'pod-a', reason: 'decommission', timeoutMs: 60_000 }, CTX);

    const result = await h.service.evaluatePodDrain(requested.drainId);

    expect(result.drain.status).toBe('draining');
    // busy-only（无租约无粘滞）与有租约的都算 pending；pod-b 的不算。
    expect(result.pending).toEqual([
      { identityId: 'agy-a', inflight: 0, stickyCount: 0 },
      { identityId: 'agy-b', inflight: 2, stickyCount: 0 },
    ]);
    // 求值不产生任何写入：仍只有 request 时的审计与事件。
    expect(h.events.map((event) => event.kind)).toEqual(['drain_requested']);
    expect(h.audits).toHaveLength(1);
    expect(h.identities.updates).toHaveLength(0);
    expect(h.sets).toHaveLength(0);
    expect(h.statements).toContain('COMMIT');
  });

  it('drain 不存在 → 404 drain_not_found；scope 不符（身份任务传给 Pod 求值）→ 400', async () => {
    const h = makeHarness({ records: [makeRecord('agy-x')], sticky: new Map([['agy-x', 1]]) });
    await expect(h.service.evaluatePodDrain(999)).rejects.toMatchObject({ code: 'drain_not_found', statusCode: 404 });
    const identityDrain = await h.service.requestIdentityDrain(ACTOR, { identityId: 'agy-x', reason: 'r' }, CTX);
    await expect(h.service.evaluatePodDrain(identityDrain.drainId)).rejects.toMatchObject({
      code: 'invalid_capacity_params',
      statusCode: 400,
    });
  });
});

describe('listDrains', () => {
  it('返回全部任务行（身份+Pod），按 drainId 序', async () => {
    const h = makeHarness({
      records: [makeRecord('agy-sticky')],
      sticky: new Map([['agy-sticky', 1]]),
    });
    await h.service.requestIdentityDrain(ACTOR, { identityId: 'agy-sticky', reason: 'shrink' }, CTX);
    await h.service.requestPodDrain(ACTOR, { podId: 'pod-a', reason: 'decommission', timeoutMs: 60_000 }, CTX);

    const drains = await h.service.listDrains();

    expect(drains).toHaveLength(2);
    expect(drains.map((drain) => [drain.scope, drain.targetId])).toEqual([
      ['identity', 'agy-sticky'],
      ['pod', 'pod-a'],
    ]);
  });
});

// ---- 活跃去重与取消（complete-capacity-runtime tasks 2.3 / 2.4） ----

describe('活跃去重（requestIdentityDrain / requestPodDrain）', () => {
  it('同身份已有 draining 任务：重复提交 409 drain_conflict（错误体扩展含 active_drain_id），零新增行/审计/事件', async () => {
    const h = makeHarness({
      records: [makeRecord('agy-sticky')],
      states: new Map([['agy-sticky', makeState('warm_idle')]]),
      sticky: new Map([['agy-sticky', 1]]),
    });
    const first = await h.service.requestIdentityDrain(ACTOR, { identityId: 'agy-sticky', reason: 'shrink' }, CTX);
    expect(first.status).toBe('draining');

    await expect(
      h.service.requestIdentityDrain(ACTOR, { identityId: 'agy-sticky', reason: 'shrink again' }, CTX)
    ).rejects.toMatchObject({ code: 'drain_conflict', statusCode: 409 });
    // 错误体扩展：active_drain_id 指向活跃任务（路由层渲染进 409 响应体）。
    const conflict = await h.service
      .requestIdentityDrain(ACTOR, { identityId: 'agy-sticky', reason: 'shrink again' }, CTX)
      .catch((error: unknown) => error);
    expect((conflict as { drainConflict?: unknown }).drainConflict).toEqual({
      scope: 'identity',
      targetId: 'agy-sticky',
      activeDrainId: first.drainId,
    });

    // 只有一条任务行；审计与事件只有首提交的两条（request 的审计 + drain_requested 事件）。
    expect(h.drains.rows()).toHaveLength(1);
    expect(h.audits).toHaveLength(1);
    expect(h.events.map((event) => event.kind)).toEqual(['drain_requested']);
    // 三次调用：首提交 COMMIT 一次，后两次被拒各 ROLLBACK 一次（冲突路径零写入）。
    expect(h.statements.filter((sql) => sql === 'COMMIT')).toHaveLength(1);
    expect(h.statements.filter((sql) => sql === 'ROLLBACK')).toHaveLength(2);
  });

  it('同 Pod 已有 draining 任务：重复提交 409；完成后（无 active 行）再次提交不受去重影响', async () => {
    const h = makeHarness();
    const first = await h.service.requestPodDrain(ACTOR, { podId: 'pod-a', reason: 'decommission', timeoutMs: 60_000 }, CTX);
    await expect(
      h.service.requestPodDrain(ACTOR, { podId: 'pod-a', reason: 'decommission again', timeoutMs: 60_000 }, CTX)
    ).rejects.toMatchObject({ code: 'drain_conflict', statusCode: 409 });

    // 取消首个任务后重提：排除集合只认 draining，cancelled 行不阻塞新任务。
    const cancelled = await h.service.cancelDrain(ACTOR, first.drainId, {}, CTX);
    expect(cancelled.status).toBe('cancelled');
    const resubmitted = await h.service.requestPodDrain(ACTOR, { podId: 'pod-a', reason: 'try again', timeoutMs: 60_000 }, CTX);
    expect(resubmitted.status).toBe('draining');
    expect(h.drains.rows()).toHaveLength(2);
  });

  it('create 撞 partial unique index（预检漏过的并发交错）→ 23505 转换为同一 drain_conflict，事务 ROLLBACK', async () => {
    const h = makeHarness({
      records: [makeRecord('agy-race')],
      // 预检返回 null（对手未提交不可见），create 注入 23505 + 约束名。
      createUniqueViolationOn: () => 'capacity_drains_active_target_uidx',
    });

    await expect(
      h.service.requestIdentityDrain(ACTOR, { identityId: 'agy-race', reason: 'raced' }, CTX)
    ).rejects.toMatchObject({ code: 'drain_conflict', statusCode: 409 });
    // 对手行不可见：activeDrainId 落 null，reason 说明并发在途。
    const conflict = await h.service
      .requestIdentityDrain(ACTOR, { identityId: 'agy-race', reason: 'raced' }, CTX)
      .catch((error: unknown) => error);
    expect((conflict as { drainConflict?: unknown }).drainConflict).toEqual({
      scope: 'identity',
      targetId: 'agy-race',
      activeDrainId: null,
    });
    expect(h.drains.rows()).toHaveLength(0);
    expect(h.audits).toHaveLength(0);
    expect(h.events).toHaveLength(0);
    expect(h.statements).toContain('ROLLBACK');
  });

  it('非本索引的唯一冲突不吞：原样上抛（不转换为 drain_conflict）', async () => {
    const h = makeHarness({
      createUniqueViolationOn: () => 'capacity_drains_some_other_uidx',
    });
    await expect(
      h.service.requestPodDrain(ACTOR, { podId: 'pod-x', reason: 'r', timeoutMs: 1000 }, CTX)
    ).rejects.toMatchObject({ code: '23505', constraint: 'capacity_drains_some_other_uidx' });
  });
});

describe('cancelDrain（取消状态机）', () => {
  it('draining → cancelled：写 finished_at、审计与 drain_cancelled 事件同事务；零身份写、零 Redis 写', async () => {
    const h = makeHarness({
      records: [makeRecord('agy-sticky')],
      states: new Map([['agy-sticky', makeState('warm_idle')]]),
      sticky: new Map([['agy-sticky', 1]]),
    });
    const requested = await h.service.requestIdentityDrain(ACTOR, { identityId: 'agy-sticky', reason: 'shrink' }, CTX);

    const cancelled = await h.service.cancelDrain(ACTOR, requested.drainId, { reason: 'ops changed mind' }, CTX);

    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.finishedAt).toEqual(new Date(T0));
    // 取消只改 drain 行与审计/事件：身份 enabled 不变、Redis 无写入（等待中的排空从未下线身份）。
    expect(h.identities.updates).toHaveLength(0);
    expect(h.sets).toHaveLength(0);
    expect(h.timeline.filter((entry) => entry.startsWith('store.setState'))).toEqual([]);
    // 审计 afterData 含 drainId/scope/targetId/status/reason。
    expect(h.audits).toHaveLength(2);
    expect(h.audits[1]?.action).toBe('capacity.drain');
    expect(h.audits[1]?.afterData).toMatchObject({
      drainId: requested.drainId,
      scope: 'identity',
      targetId: 'agy-sticky',
      status: 'cancelled',
      reason: 'ops changed mind',
    });
    // 事件：drain_requested → drain_cancelled，before/after 状态与 details 齐全。
    expect(h.events.map((event) => event.kind)).toEqual(['drain_requested', 'drain_cancelled']);
    expect(h.events[1]?.beforeState).toBe('draining');
    expect(h.events[1]?.afterState).toBe('cancelled');
    expect(h.events[1]?.details).toMatchObject({ drainId: requested.drainId, scope: 'identity', targetId: 'agy-sticky' });
    expect(h.statements).toContain('COMMIT');
  });

  it('pod 排空取消：drain_cancelled 事件不带 identityId；详情含 scope=pod', async () => {
    const h = makeHarness();
    const requested = await h.service.requestPodDrain(ACTOR, { podId: 'pod-a', reason: 'decommission', timeoutMs: 60_000 }, CTX);

    const cancelled = await h.service.cancelDrain(ACTOR, requested.drainId, {}, CTX);

    expect(cancelled.status).toBe('cancelled');
    expect(h.events[1]?.identityId).toBeUndefined();
    expect(h.events[1]?.details).toMatchObject({ scope: 'pod', targetId: 'pod-a' });
  });

  it('重复取消已 cancelled：幂等返回原记录，零写入、零重复审计/事件', async () => {
    const h = makeHarness({
      records: [makeRecord('agy-sticky')],
      states: new Map([['agy-sticky', makeState('warm_idle')]]),
      sticky: new Map([['agy-sticky', 1]]),
    });
    const requested = await h.service.requestIdentityDrain(ACTOR, { identityId: 'agy-sticky', reason: 'shrink' }, CTX);
    await h.service.cancelDrain(ACTOR, requested.drainId, { reason: 'first' }, CTX);

    const again = await h.service.cancelDrain(ACTOR, requested.drainId, { reason: 'second' }, CTX);

    expect(again.status).toBe('cancelled');
    expect(again.drainId).toBe(requested.drainId);
    expect(h.audits).toHaveLength(2); // request + 首次 cancel，无第三条。
    expect(h.events.map((event) => event.kind)).toEqual(['drain_requested', 'drain_cancelled']);
    // 重复取消走幂等早退：无第三次事务（request 与首次 cancel 各一次 COMMIT）。
    expect(h.statements.filter((sql) => sql === 'COMMIT')).toHaveLength(2);
  });

  it('completed/timeout 终态取消 → 409 drain_conflict（reason 含当前终态），零新审计/事件', async () => {
    const h = makeHarness({ records: [makeRecord('agy-done')] });
    const requested = await h.service.requestIdentityDrain(ACTOR, { identityId: 'agy-done', reason: 'shrink' }, CTX);
    expect(requested.status).toBe('completed');

    await expect(h.service.cancelDrain(ACTOR, requested.drainId, {}, CTX)).rejects.toMatchObject({
      code: 'drain_conflict',
      statusCode: 409,
    });
    const error = await h.service.cancelDrain(ACTOR, requested.drainId, {}, CTX).catch((e: unknown) => e);
    expect((error as Error).message).toContain("status='completed'");
    expect(h.audits).toHaveLength(1);
    expect(h.events.map((event) => event.kind)).toEqual(['drain_requested', 'drain_finished']);
  });

  it('drain 不存在 → 404 drain_not_found', async () => {
    const h = makeHarness();
    await expect(h.service.cancelDrain(ACTOR, 999, {}, CTX)).rejects.toMatchObject({
      code: 'drain_not_found',
      statusCode: 404,
    });
  });

  it('条件 UPDATE 落败（并发对手已收尾 completed）→ 重读取行按终态 409，输家零写入', async () => {
    const h = makeHarness({
      records: [makeRecord('agy-sticky')],
      states: new Map([['agy-sticky', makeState('warm_idle')]]),
      sticky: new Map([['agy-sticky', 1]]),
      drainRaceHook: (records) => {
        // 模拟并发对手在 cancel 条件 UPDATE 之前完成收尾。
        for (const record of records.values()) {
          if (record.status === 'draining') {
            record.status = 'completed';
            record.finishedAt = new Date(T0);
          }
        }
      },
    });
    const requested = await h.service.requestIdentityDrain(ACTOR, { identityId: 'agy-sticky', reason: 'shrink' }, CTX);

    await expect(h.service.cancelDrain(ACTOR, requested.drainId, {}, CTX)).rejects.toMatchObject({
      code: 'drain_conflict',
      statusCode: 409,
    });
    // 输家零写入：timeline 无 cancel 成功痕迹（drains.cancel 仍被调用但匹配 0 行），无新审计/事件。
    expect(h.audits).toHaveLength(1);
    expect(h.events.map((event) => event.kind)).toEqual(['drain_requested']);
  });

  it('条件 UPDATE 落败（并发对手已取消）→ 重读取行返回 cancelled 原记录（幂等路径）', async () => {
    const h = makeHarness({
      records: [makeRecord('agy-sticky')],
      states: new Map([['agy-sticky', makeState('warm_idle')]]),
      sticky: new Map([['agy-sticky', 1]]),
      drainRaceHook: (records) => {
        for (const record of records.values()) {
          if (record.status === 'draining') {
            record.status = 'cancelled';
            record.finishedAt = new Date(T0);
          }
        }
      },
    });
    const requested = await h.service.requestIdentityDrain(ACTOR, { identityId: 'agy-sticky', reason: 'shrink' }, CTX);

    const result = await h.service.cancelDrain(ACTOR, requested.drainId, {}, CTX);
    expect(result.status).toBe('cancelled');
    expect(result.drainId).toBe(requested.drainId);
  });
});

describe('DrainExclusionSelector（排空候选过滤包装器）', () => {
  /** 构造一个记录入参的内层选择器假件。 */
  function makeInner(output: CandidateSelectOutput) {
    const calls: Array<{ model: string; excludeIdentityId?: string; nowMs?: number }> = [];
    return {
      calls,
      select: async (input: { model: string; excludeIdentityId?: string; nowMs?: number }): Promise<CandidateSelectOutput> => {
        calls.push(input);
        return output;
      },
    };
  }

  it('draining 身份从 candidates 移除进 excluded（reason=draining），原有 excluded 条目保留', async () => {
    const inner = makeInner({
      candidates: [makeRecord('agy-a'), makeRecord('agy-b'), makeRecord('agy-c')],
      excluded: [{ identityId: 'agy-z', reason: 'disabled' }],
    });
    const selector = new DrainExclusionSelector({
      inner,
      drainingIdentityIds: async () => new Set(['agy-b']),
    });

    const output = await selector.select({ model: 'model-a', nowMs: T0 });

    expect(output.candidates.map((record) => record.identityId)).toEqual(['agy-a', 'agy-c']);
    expect(output.excluded).toEqual([
      { identityId: 'agy-z', reason: 'disabled' },
      { identityId: 'agy-b', reason: 'draining' },
    ]);
    expect(inner.calls).toEqual([{ model: 'model-a', nowMs: T0 }]);
  });

  it('无 draining 身份时透传内层结果', async () => {
    const inner = makeInner({
      candidates: [makeRecord('agy-a')],
      excluded: [{ identityId: 'agy-z', reason: 'disabled' }],
    });
    const selector = new DrainExclusionSelector({ inner, drainingIdentityIds: async () => new Set() });

    const output = await selector.select({ model: 'model-a' });

    expect(output.candidates).toEqual([makeRecord('agy-a')]);
    expect(output.excluded).toEqual([{ identityId: 'agy-z', reason: 'disabled' }]);
  });

  it("reason 词汇独立：'draining' 是 capacity 自有词汇，不进调度侧 CANDIDATE_EXCLUSION_REASONS", () => {
    expect(DRAIN_EXCLUSION_REASON).toBe('draining');
    expect(Object.values(CANDIDATE_EXCLUSION_REASONS)).not.toContain('draining');
  });
});
