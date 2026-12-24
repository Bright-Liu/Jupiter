import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Redis } from 'ioredis';
import { type Client as PgAdminClient, type Pool } from 'pg';

import { closeDb, createDb } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import { CandidateSelector } from '../../src/scheduling/candidate-selector.js';
import { IdentityRepository, type PoolIdentityCreateInput } from '../../src/scheduling/identity-repository.js';
import {
  type IdentityStateEntry,
  IdentityStateStore,
  SCHEDULING_KEY_PREFIX,
} from '../../src/scheduling/identity-state-store.js';
import { DispatchService } from '../../src/scheduling/dispatch-service.js';
import { SchedulingUnavailableError } from '../../src/scheduling/scheduling-errors.js';
import { SchedulingEventRepository } from '../../src/scheduling/scheduling-event-repository.js';
import { resolveSessionKey } from '../../src/scheduling/session-resolver.js';
import { PENDING_DISPATCH, FakeSeatAgent } from '../../src/scheduling/seat-agent.js';
import { StickyManager } from '../../src/scheduling/sticky-manager.js';
import {
  createAdminClient,
  dropSeatControlSchema,
  integrationDatabaseUrl,
  integrationRedisUrl,
  truncateSchedulingTables,
} from './support.js';

/**
 * DispatchService 集成测试（tasks.md 2.3 后半 + 2.4：派发全链路）。
 *
 * 执行状态 DEFERRED（2026-12-24 本地资源裁定）：本文件需要真实 PostgreSQL + Redis，
 * 本地容器验证移至真机环境统一执行，本地权威验证只有 npm test（unit）与
 * npm run typecheck。运行前置与其余集成测试一致：`docker compose up -d` 后以
 * DATABASE_URL / REDIS_URL 提供连接串。
 *
 * 覆盖面（brief Step 1 逐条）：
 * - 正常完成：租约释放、状态回 warm_idle（pod=注入 POD_ID）、dispatch_finished 事件、
 *   首次派发落粘滞绑定且上游会话号取 agent 返回值。
 * - 粘滞优先：候选里有更低字典序身份，仍派绑定身份并携带原上游会话号，不记重绑定事件。
 * - 身份用完重建：绑定身份 quota_exhausted → sticky_rebind 事件（reason=排除原因）+ 派新身份，
 *   新绑定上游会话号从 agent 返回值取。
 * - 取消：signal abort → outcome=cancelled、租约归零、状态回 warm_idle。
 * - 超时：agent 挂起超 timeoutMs → outcome=timeout、租约归零、agent.cancel 被调。
 * - 上游错误：outcome=upstream_error、租约归零、不换号（agent 只被调一次）、状态不迁移
 *   （保持 busy，故障处置归 Task 9）、不落新绑定。
 * - 无可用身份：抛 SchedulingUnavailableError 且 agent 零调用、dispatch_unavailable 事件已落、
 *   retryAfterSeconds 取全池最早冷却截止剩余秒。
 * - 兜底 30s：被排除身份无任何冷却截止信息时 retryAfterSeconds=30（2.4 铁律的兜底值）。
 * - 重复释放：dispatch 结束后手动再 release 同 leaseId 返回 false（释放幂等）。
 * - 白名单外拒绝（concurrency_full / model_mismatch）：绑定身份被白名单外原因排除 →
 *   抛 SchedulingUnavailableError、绑定保持原样、无 sticky_rebind、agent 零调用
 *   （REBIND_ELIGIBLE_REASONS 白名单：只有冻结/用完/认证不可恢复才重建绑定）。
 * - 释放守卫：回合完成前身份被并发置 cooldown → 释放路径不回迁 warm_idle（CAS 重读
 *   重试不得追上 fault-handler 的处置写入），租约照常释放、事件照记。
 * - 占用全败：acquireInflightSlot 一律 {ok:false} → 拒绝且 agent 零调用，事件
 *   details.stage='occupancy'（与无候选的 selection 区分）。
 *
 * 2.4 铁律钉子：无可用身份的拒绝全部发生在 FakeSeatAgent.dispatch 之前（dispatchCalls 为空）；
 * SchedulingUnavailableError 不是 AppError，错误断言不依赖任何 draft 错误码。
 */

/** 本实例 POD_ID（DispatchService 构造注入）；健康 Pod 集合必须包含它。 */
const POD_ID = 'pod-dispatch-test';

/** 固定调用方与请求模型。 */
const CALLER = 'new-api-1';
const MODEL = 'model-a';

/** 等待条件成立（轮询），超时抛错。挂起派发的出现没有精确完成信号，用轮询断言。 */
async function waitFor(
  condition: () => Promise<boolean>,
  { timeoutMs = 2_000, stepMs = 20 }: { timeoutMs?: number; stepMs?: number } = {}
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
  throw new Error(`condition not met within ${timeoutMs}ms`);
}

/** SCAN 遍历并删除全部调度键，让用例之间从空键空间开始。 */
async function deleteSchedulingKeys(redis: Pick<Redis, 'scan' | 'del'>): Promise<void> {
  let cursor = '0';
  do {
    const [next, keys] = await redis.scan(cursor, 'MATCH', `${SCHEDULING_KEY_PREFIX}*`, 'COUNT', 100);
    cursor = next;
    if (keys.length > 0) await redis.del(...keys);
  } while (cursor !== '0');
}

/** breaker 桩的可拨动状态：pool 与 channel2 两个 scope 各一个开关（用例默认全关）。 */
interface BreakerStubState {
  pool: boolean;
  channel2: boolean;
}

/** breaker 桩：isBreaked 按可拨动状态返回，满足注入接口的最小形状。 */
function createBreakerStub(state: BreakerStubState = { pool: false, channel2: false }) {
  return {
    state,
    probe: {
      async isBreaked(scope: 'pool' | 'channel:channel2'): Promise<boolean> {
        return scope === 'pool' ? state.pool : state.channel2;
      },
    },
  };
}

/** 模型封锁桩：活跃封锁集合按 `identityId:model` 记录（本文件用例不拨动它）。 */
function createModelBlockStub() {
  const blocked = new Set<string>();
  return {
    blocked,
    probe: {
      async hasActiveBlock(identityId: string, model: string): Promise<boolean> {
        return blocked.has(`${identityId}:${model}`);
      },
    },
  };
}

/** 登记一条最小合法身份（pool_identities），默认全健康（启用、未冻结、无冷却、有余量）。 */
async function seedIdentity(
  identities: IdentityRepository,
  identityId: string,
  overrides: Partial<PoolIdentityCreateInput> = {}
): Promise<void> {
  await identities.create({
    identityId,
    channel: 'channel1',
    projectRef: 'proj-a',
    credentialRef: `k8s:secret/jupiter/credentials/${identityId}`,
    allowedModels: [MODEL],
    maxConcurrency: 2,
    ...overrides,
  });
}

/** 一次派发回合的最小请求，attemptId/correlationId/sessionId 可覆盖。 */
function makeRoundReq(overrides: {
  attemptId?: string;
  correlationId?: string;
  sessionId?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
} = {}) {
  const sessionId = overrides.sessionId ?? 'sess-dispatch';
  return {
    callerId: CALLER,
    model: MODEL,
    correlationId: overrides.correlationId ?? 'corr-dispatch',
    session: resolveSessionKey({ callerId: CALLER, sessionId }),
    attemptId: overrides.attemptId ?? 'att-dispatch',
    signal: overrides.signal,
    timeoutMs: overrides.timeoutMs ?? 5_000,
  };
}

describe('DispatchService（真实 PG + Redis，FakeSeatAgent 注入）', () => {
  let admin: PgAdminClient;
  let pool: Pool;
  let redis: Redis;
  let identities: IdentityRepository;
  let store: IdentityStateStore;
  let events: SchedulingEventRepository;
  let breakerStub: ReturnType<typeof createBreakerStub>;
  let selector: CandidateSelector;
  let sticky: StickyManager;

  beforeAll(async () => {
    const databaseUrl = integrationDatabaseUrl();
    admin = await createAdminClient(databaseUrl);
    await dropSeatControlSchema(admin);
    await runMigrations({ databaseUrl });
    pool = await createDb({ databaseUrl });
    redis = new Redis(integrationRedisUrl());
    identities = new IdentityRepository(pool);
    store = new IdentityStateStore({ redis });
    events = new SchedulingEventRepository(pool);
  });

  beforeEach(async () => {
    await truncateSchedulingTables(admin);
    await deleteSchedulingKeys(redis);
    // 每个用例重建桩与选择器：breaker 双 scope 关闭、无模型封锁、健康 Pod 含本实例。
    breakerStub = createBreakerStub();
    selector = new CandidateSelector({
      identities,
      store,
      breakers: breakerStub.probe,
      modelBlocks: createModelBlockStub().probe,
      healthyPods: () => Promise.resolve(new Set([POD_ID, 'pod-a'])),
    });
    sticky = new StickyManager({ store, events });
  });

  afterAll(async () => {
    await redis.quit();
    await closeDb(pool);
    await admin.end();
  });

  /** 按当前用例的依赖装配 DispatchService（agent 脚本各用例不同，逐例新建）。 */
  function buildService(agent: FakeSeatAgent): DispatchService {
    return new DispatchService({
      sticky,
      selector,
      store,
      identities,
      events,
      agent,
      podId: POD_ID,
    });
  }

  it('正常完成：租约释放、状态 warm_idle（pod=POD_ID）、dispatch_finished 事件、首派落绑定', async () => {
    await seedIdentity(identities, 'agy-aaa');
    const key = resolveSessionKey({ callerId: CALLER, sessionId: 'sess-ok' });
    const agent = new FakeSeatAgent([{ ok: true, attemptRef: 'att-ok', upstreamSessionId: 'acp-sess-1' }]);
    const service = buildService(agent);

    const outcome = await service.dispatchRound({ ...makeRoundReq({ sessionId: 'sess-ok', attemptId: 'att-ok' }) });

    expect(outcome).toEqual({ status: 'completed', identityId: 'agy-aaa', upstreamSessionId: 'acp-sess-1' });
    // 租约释放：存活租约归零。
    await expect(store.countInflight('agy-aaa')).resolves.toBe(0);
    // 状态迁移：busy → warm_idle，pod 是本实例注入值。
    const state = await store.getState('agy-aaa');
    expect(state?.state).toBe('warm_idle');
    expect(state?.pod).toBe(POD_ID);
    // 收尾事件：dispatch_finished，details 带 outcome。
    const finished = await events.list({ kind: 'dispatch_finished', limit: 10, offset: 0 });
    expect(finished.total).toBe(1);
    const event = finished.events[0];
    expect(event?.identityId).toBe('agy-aaa');
    expect(event?.callerId).toBe(CALLER);
    expect(event?.correlationId).toBe('corr-dispatch');
    expect(event?.details).toMatchObject({ outcome: 'completed' });
    // 首次派发落粘滞绑定，上游会话号从 agent 返回值取。
    await expect(sticky.resolveBinding(key)).resolves.toMatchObject({
      identityId: 'agy-aaa',
      upstreamSessionId: 'acp-sess-1',
    });
  });

  it('粘滞优先：候选有更低字典序身份，仍派绑定身份并携带原上游会话号，不记重绑定', async () => {
    await seedIdentity(identities, 'agy-aaa');
    await seedIdentity(identities, 'agy-zzz');
    const key = resolveSessionKey({ callerId: CALLER, sessionId: 'sess-sticky' });
    await sticky.bind(key, 'agy-zzz', 'acp-existing', { reason: 'first_dispatch', callerId: CALLER });
    const agent = new FakeSeatAgent([{ ok: true, attemptRef: 'att-sticky', upstreamSessionId: 'acp-existing' }]);
    const service = buildService(agent);

    const outcome = await service.dispatchRound({
      ...makeRoundReq({ sessionId: 'sess-sticky', attemptId: 'att-sticky' }),
    });

    // 字典序更小的 agy-aaa 也在候选，但粘滞绑定优先：派 agy-zzz。
    expect(outcome.status).toBe('completed');
    expect(outcome.identityId).toBe('agy-zzz');
    expect(agent.dispatchCalls[0]?.identityId).toBe('agy-zzz');
    expect(agent.dispatchCalls[0]?.upstreamSessionId).toBe('acp-existing');
    // 绑定身份仍可选：无重绑定事件，绑定本身不被重写（generation 不变）。
    await expect(events.list({ kind: 'sticky_rebind', limit: 10, offset: 0 })).resolves.toMatchObject({
      total: 0,
    });
    await expect(sticky.resolveBinding(key)).resolves.toMatchObject({ identityId: 'agy-zzz', generation: 1 });
  });

  it('身份用完重建：绑定身份 quota_exhausted → sticky_rebind 事件 + 派新身份，新会话号取 agent 返回值', async () => {
    await seedIdentity(identities, 'agy-old', { quotaExhausted: true });
    await seedIdentity(identities, 'agy-new');
    const key = resolveSessionKey({ callerId: CALLER, sessionId: 'sess-rebuild' });
    await sticky.bind(key, 'agy-old', 'acp-old', { reason: 'first_dispatch', callerId: CALLER });
    const agent = new FakeSeatAgent([{ ok: true, attemptRef: 'att-rebuild', upstreamSessionId: 'acp-new' }]);
    const service = buildService(agent);

    const outcome = await service.dispatchRound({
      ...makeRoundReq({ sessionId: 'sess-rebuild', attemptId: 'att-rebuild' }),
    });

    expect(outcome).toEqual({
      status: 'completed',
      identityId: 'agy-new',
      upstreamSessionId: 'acp-new',
      rebindReason: 'quota_exhausted',
    });
    // 重绑定原因 = 排除原因；前后 identityId 记录换代轨迹。
    const rebinds = await events.list({ kind: 'sticky_rebind', limit: 10, offset: 0 });
    expect(rebinds.total).toBe(1);
    const rebind = rebinds.events[0];
    expect(rebind?.reason).toBe('quota_exhausted');
    expect(rebind?.beforeState).toBe('agy-old');
    expect(rebind?.afterState).toBe('agy-new');
    // 新绑定上游会话 id 从 agent 返回值取（不是旧绑定的 acp-old）。
    await expect(sticky.resolveBinding(key)).resolves.toMatchObject({
      identityId: 'agy-new',
      upstreamSessionId: 'acp-new',
      generation: 2,
    });
  });

  it('取消：signal abort → outcome=cancelled、租约归零、状态回 warm_idle', async () => {
    await seedIdentity(identities, 'agy-aaa');
    const controller = new AbortController();
    const agent = new FakeSeatAgent([PENDING_DISPATCH]);
    const service = buildService(agent);

    const round = service.dispatchRound({ ...makeRoundReq({ signal: controller.signal }) });
    // 等 dispatch 真正挂起再取消，保证取消发生在占用之后。
    await waitFor(async () => agent.pendingDispatches.length === 1);
    controller.abort();

    await expect(round).resolves.toMatchObject({ status: 'cancelled', identityId: 'agy-aaa' });
    await expect(store.countInflight('agy-aaa')).resolves.toBe(0);
    await expect(store.getState('agy-aaa')).resolves.toMatchObject({ state: 'warm_idle' });
    const finished = await events.list({ kind: 'dispatch_finished', limit: 10, offset: 0 });
    expect(finished.events[0]?.details).toMatchObject({ outcome: 'cancelled' });
  });

  it('超时：agent 挂起超 timeoutMs → outcome=timeout、租约归零、agent.cancel 被调', async () => {
    await seedIdentity(identities, 'agy-aaa');
    const agent = new FakeSeatAgent([PENDING_DISPATCH]);
    const service = buildService(agent);

    const outcome = await service.dispatchRound({ ...makeRoundReq({ attemptId: 'att-timeout', timeoutMs: 80 }) });

    expect(outcome).toEqual({ status: 'timeout', identityId: 'agy-aaa' });
    expect(agent.cancelCalls).toEqual(['att-timeout']);
    await expect(store.countInflight('agy-aaa')).resolves.toBe(0);
    await expect(store.getState('agy-aaa')).resolves.toMatchObject({ state: 'warm_idle' });
    const finished = await events.list({ kind: 'dispatch_finished', limit: 10, offset: 0 });
    expect(finished.events[0]?.details).toMatchObject({ outcome: 'timeout' });
  });

  it('上游错误：outcome=upstream_error、租约归零、不换号（agent 只被调一次）、状态不迁移', async () => {
    await seedIdentity(identities, 'agy-aaa');
    const key = resolveSessionKey({ callerId: CALLER, sessionId: 'sess-upstream' });
    const agent = new FakeSeatAgent([
      { ok: false, outcome: 'upstream_error', errorClass: 'server_5xx', retryable: true },
    ]);
    const service = buildService(agent);

    const outcome = await service.dispatchRound({
      ...makeRoundReq({ sessionId: 'sess-upstream', attemptId: 'att-upstream' }),
    });

    expect(outcome).toEqual({ status: 'upstream_error', identityId: 'agy-aaa' });
    // 不换号：没有第二次派发，也没有新绑定。
    expect(agent.dispatchCalls).toHaveLength(1);
    await expect(sticky.resolveBinding(key)).resolves.toBeNull();
    // 租约照常释放；状态迁移交给 Task 9 故障处理器，本任务保持 busy 不动。
    await expect(store.countInflight('agy-aaa')).resolves.toBe(0);
    await expect(store.getState('agy-aaa')).resolves.toMatchObject({ state: 'busy' });
    const finished = await events.list({ kind: 'dispatch_finished', limit: 10, offset: 0 });
    expect(finished.events[0]?.details).toMatchObject({ outcome: 'upstream_error', errorClass: 'server_5xx' });
  });

  it('无可用身份：抛 SchedulingUnavailableError、agent 零调用、事件已落、retryAfter 取最早冷却截止', async () => {
    // 唯一身份带 60 秒 PG 冷却：候选为空，冷却截止是全池唯一的截止信息。
    await seedIdentity(identities, 'agy-cool', { cooldownUntil: new Date(Date.now() + 60_000) });
    const agent = new FakeSeatAgent([]);
    const service = buildService(agent);

    let error: unknown;
    try {
      await service.dispatchRound(makeRoundReq());
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(SchedulingUnavailableError);
    const unavailable = error as SchedulingUnavailableError;
    // 2.4 铁律：拒绝发生在调用 agent 之前。
    expect(agent.dispatchCalls).toHaveLength(0);
    expect(agent.cancelCalls).toHaveLength(0);
    // retryAfterSeconds = 全池最早冷却截止剩余秒（60s 减去断言间隙，上界 60 下界留漂移余量）。
    expect(unavailable.retryAfterSeconds).toBeGreaterThan(50);
    expect(unavailable.retryAfterSeconds).toBeLessThanOrEqual(60);
    // 事件已落：dispatch_unavailable，details 记录模型与排除名单。
    const unavailableEvents = await events.list({ kind: 'dispatch_unavailable', limit: 10, offset: 0 });
    expect(unavailableEvents.total).toBe(1);
    expect(unavailableEvents.events[0]?.details).toMatchObject({ model: MODEL, retryAfterSeconds: unavailable.retryAfterSeconds });
    expect(unavailableEvents.events[0]?.details).toMatchObject({
      exclusions: [{ identityId: 'agy-cool', reason: 'cooldown' }],
    });
  });

  it('兜底 30s：被排除身份无任何冷却截止信息时 retryAfterSeconds=30', async () => {
    // quota_exhausted 排除无冷却截止（fault 处置未写 cooldownUntil）：拿不到截止就用兜底值。
    await seedIdentity(identities, 'agy-quota', { quotaExhausted: true });
    const agent = new FakeSeatAgent([]);
    const service = buildService(agent);

    let error: unknown;
    try {
      await service.dispatchRound(makeRoundReq());
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(SchedulingUnavailableError);
    expect((error as SchedulingUnavailableError).retryAfterSeconds).toBe(30);
    expect(agent.dispatchCalls).toHaveLength(0);
  });

  it('重复释放：dispatch 结束后手动再 release 同 leaseId 返回 false', async () => {
    await seedIdentity(identities, 'agy-aaa');
    const agent = new FakeSeatAgent([{ ok: true, attemptRef: 'att-release', upstreamSessionId: 'acp-rel' }]);
    const service = buildService(agent);

    await service.dispatchRound({ ...makeRoundReq({ sessionId: 'sess-release', attemptId: 'att-release' }) });

    // dispatch_finished 的 details 带本次租约 leaseId，供审计与幂等验证。
    const finished = await events.list({ kind: 'dispatch_finished', limit: 10, offset: 0 });
    const leaseId = finished.events[0]?.details.leaseId;
    expect(typeof leaseId).toBe('string');
    // 服务内已释放过一次；同 leaseId 再释放必须返回 false 且不抛（释放幂等）。
    await expect(store.releaseInflightLease('agy-aaa', leaseId as string)).resolves.toBe(false);
    await expect(store.countInflight('agy-aaa')).resolves.toBe(0);
  });

  it('白名单外拒绝（concurrency_full）：绑定身份并发满 → 按无可用拒绝且绑定不变、无 sticky_rebind', async () => {
    // 绑定身份 agy-old 满并发（maxConcurrency=1 + 一条存活租约），agy-new 健康在候选：
    // concurrency_full 是暂态，即使池里还有其他候选也不重建绑定（会话迁移修不了暂态）。
    await seedIdentity(identities, 'agy-old', { maxConcurrency: 1 });
    await seedIdentity(identities, 'agy-new');
    await store.acquireInflightLease('agy-old', 60_000);
    const key = resolveSessionKey({ callerId: CALLER, sessionId: 'sess-full' });
    await sticky.bind(key, 'agy-old', 'acp-old', { reason: 'first_dispatch', callerId: CALLER });
    const agent = new FakeSeatAgent([]);
    const service = buildService(agent);

    let error: unknown;
    try {
      await service.dispatchRound({ ...makeRoundReq({ sessionId: 'sess-full' }) });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(SchedulingUnavailableError);
    // 2.4 铁律：拒绝发生在调用 agent 之前（agy-new 在候选也不派）。
    expect(agent.dispatchCalls).toHaveLength(0);
    expect(agent.cancelCalls).toHaveLength(0);
    // 绑定保持原样：不重建、不清除、无重绑定事件。
    await expect(sticky.resolveBinding(key)).resolves.toMatchObject({ identityId: 'agy-old', generation: 1 });
    await expect(events.list({ kind: 'sticky_rebind', limit: 10, offset: 0 })).resolves.toMatchObject({
      total: 0,
    });
    // 事件已落：details 带绑定身份与排除原因（排除名单里无冷却截止，retryAfter 兜底 30s）。
    const unavailableEvents = await events.list({ kind: 'dispatch_unavailable', limit: 10, offset: 0 });
    expect(unavailableEvents.total).toBe(1);
    expect(unavailableEvents.events[0]?.details).toMatchObject({
      model: MODEL,
      stage: 'selection',
      bindingIdentityId: 'agy-old',
      bindingExclusionReason: 'concurrency_full',
      retryAfterSeconds: 30,
      exclusions: [{ identityId: 'agy-old', reason: 'concurrency_full' }],
    });
  });

  it('白名单外拒绝（model_mismatch）：绑定身份模型不匹配 → 按无可用拒绝且绑定不变', async () => {
    // 绑定身份 agy-old 不支持请求模型（配置/调用不匹配，迁移会话修不了配置）；agy-new 支持。
    await seedIdentity(identities, 'agy-old', { allowedModels: ['model-b'] });
    await seedIdentity(identities, 'agy-new');
    const key = resolveSessionKey({ callerId: CALLER, sessionId: 'sess-mismatch' });
    await sticky.bind(key, 'agy-old', 'acp-old', { reason: 'first_dispatch', callerId: CALLER });
    const agent = new FakeSeatAgent([]);
    const service = buildService(agent);

    let error: unknown;
    try {
      await service.dispatchRound({ ...makeRoundReq({ sessionId: 'sess-mismatch' }) });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(SchedulingUnavailableError);
    expect(agent.dispatchCalls).toHaveLength(0);
    expect(agent.cancelCalls).toHaveLength(0);
    // 绑定保持原样：model_mismatch 属配置问题，重绑定不能修复它。
    await expect(sticky.resolveBinding(key)).resolves.toMatchObject({ identityId: 'agy-old', generation: 1 });
    await expect(events.list({ kind: 'sticky_rebind', limit: 10, offset: 0 })).resolves.toMatchObject({
      total: 0,
    });
    const unavailableEvents = await events.list({ kind: 'dispatch_unavailable', limit: 10, offset: 0 });
    expect(unavailableEvents.total).toBe(1);
    expect(unavailableEvents.events[0]?.details).toMatchObject({
      stage: 'selection',
      bindingIdentityId: 'agy-old',
      bindingExclusionReason: 'model_mismatch',
    });
  });

  it('释放守卫：回合完成前身份被并发置 cooldown → 不回迁 warm_idle，租约照常释放、事件照记', async () => {
    await seedIdentity(identities, 'agy-aaa');
    const agent = new FakeSeatAgent([{ ok: true, attemptRef: 'att-guard', upstreamSessionId: 'acp-guard' }]);
    // 包装 dispatch：派发返回前把身份状态盲写为 cooldown（模拟 fault-handler 的并发处置
    // 写入，与 writeTransition 同款盲写 generation+1、清 pod）。
    const innerDispatch = agent.dispatch.bind(agent);
    agent.dispatch = async (req) => {
      const current = await store.getState('agy-aaa');
      await store.setState('agy-aaa', {
        state: 'cooldown',
        pod: null,
        generation: (current?.generation ?? 0) + 1,
        updatedAtMs: Date.now(),
      });
      return innerDispatch(req);
    };
    const service = buildService(agent);

    const outcome = await service.dispatchRound({
      ...makeRoundReq({ sessionId: 'sess-guard', attemptId: 'att-guard' }),
    });

    // 守卫只放弃状态迁移：回合照常完成，租约与收尾事件不受影响。
    expect(outcome.status).toBe('completed');
    expect(outcome.identityId).toBe('agy-aaa');
    // 处置态保持 cooldown：CAS 重读重试不得把故障处置盲写回 warm_idle。
    await expect(store.getState('agy-aaa')).resolves.toMatchObject({ state: 'cooldown', pod: null });
    await expect(store.countInflight('agy-aaa')).resolves.toBe(0);
    const finished = await events.list({ kind: 'dispatch_finished', limit: 10, offset: 0 });
    expect(finished.events[0]?.details).toMatchObject({ outcome: 'completed', leaseId: expect.any(String) });
  });

  it('占用全败（occupancy）：acquireInflightSlot 一律 {ok:false} → 拒绝、agent 零调用、事件 stage=occupancy', async () => {
    await seedIdentity(identities, 'agy-aaa');
    const agent = new FakeSeatAgent([]);
    const service = buildService(agent);
    // 包装占用原语：候选存在但名额一律占用失败（选择与占用之间的并发满竞态钉子）。
    const originalAcquire = store.acquireInflightSlot.bind(store);
    store.acquireInflightSlot = async (): Promise<{ ok: false }> => ({ ok: false });
    let error: unknown;
    try {
      await service.dispatchRound({ ...makeRoundReq({ sessionId: 'sess-occupancy' }) });
    } catch (caught) {
      error = caught;
    } finally {
      store.acquireInflightSlot = originalAcquire;
    }
    expect(error).toBeInstanceOf(SchedulingUnavailableError);
    // 2.4 铁律：占用阶段的拒绝同样发生在调用 agent 之前。
    expect(agent.dispatchCalls).toHaveLength(0);
    expect(agent.cancelCalls).toHaveLength(0);
    // 事件已落：stage=occupancy（有候选但全部占用失败，与无候选的 selection 区分）。
    const unavailableEvents = await events.list({ kind: 'dispatch_unavailable', limit: 10, offset: 0 });
    expect(unavailableEvents.total).toBe(1);
    expect(unavailableEvents.events[0]?.details).toMatchObject({
      model: MODEL,
      stage: 'occupancy',
      retryAfterSeconds: 30,
      exclusions: [],
    });
  });
});
