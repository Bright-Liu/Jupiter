import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Redis } from 'ioredis';
import { type Client as PgAdminClient, type Pool } from 'pg';

import { closeDb, createDb } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import { SchedulingBreakerStore } from '../../src/scheduling/breaker-store.js';
import { CandidateSelector } from '../../src/scheduling/candidate-selector.js';
import { DispatchService, type DispatchOutcome } from '../../src/scheduling/dispatch-service.js';
import { FaultHandler } from '../../src/scheduling/fault-handler.js';
import { IdentityRepository, type PoolIdentityCreateInput } from '../../src/scheduling/identity-repository.js';
import { IdentityStateStore, SCHEDULING_KEY_PREFIX } from '../../src/scheduling/identity-state-store.js';
import { ModelBlockStore } from '../../src/scheduling/model-block-store.js';
import { SchedulingEventRepository } from '../../src/scheduling/scheduling-event-repository.js';
import { SchedulingUnavailableError } from '../../src/scheduling/scheduling-errors.js';
import { PolicyRepository } from '../../src/scheduling/policy-repository.js';
import { resolveSessionKey } from '../../src/scheduling/session-resolver.js';
import { StateReconciler } from '../../src/scheduling/state-reconciler.js';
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
 * 双副本一致性集成测试（tasks.md 6.1 的 fake core 验证 + Task 12 brief Step 1 逐字）。
 *
 * 执行状态 DEFERRED（2026-12-24 本地资源裁定）：本文件需要真实 PostgreSQL + Redis，
 * 本地容器验证移至真机环境统一执行，本地权威验证只有 npm test（unit）、
 * npm run typecheck 与对本文件的 standalone 严格 tsc。运行前置与其余集成测试一致：
 * `docker compose up -d` 后以 DATABASE_URL / REDIS_URL 提供连接串。
 *
 * 6.1 阻塞记录：seat-ledger 真实聚合与 add-agy-runtime 测试实例未就绪，按 tasks.md 6.1
 * 原文「若依赖未就绪，记录阻塞并用 fake 完成 core 验证」执行——本文件即该 fake core 验证。
 * 未覆盖、留待真机的部分：真实双进程（本文件是单进程内两个独立装配，共享同一 PG pool 与
 * 同一 Redis 实例）、seat-ledger 聚合、agy-runtime 测试实例。
 *
 * 副本模拟方式（brief Interfaces 逐字「两个 DispatchService 实例、两个 IdentityStateStore
 * 实例共享同 Redis/PG，模拟两副本进程内隔离」）：
 * - 副本 A / 副本 B 各自独立装配 DispatchService + StickyManager + CandidateSelector +
 *   FaultHandler + IdentityStateStore，互不共享任何实例。
 * - IdentityStateStore 连接铁律（identity-state-store 头注释「实例级互斥契约」）：一个
 *   store 实例独占一条 ioredis 连接，两个 store 实例 = 两条 new Redis(url) 连接。副本间
 *   并发（用例 2 的单名额竞抢）正是跨连接并发，由 Redis WATCH 本身保护。
 * - PG 共享同一连接池（一个 createDb pool，两个副本各建自己的仓库实例跑在它上面）；
 *   仓库无实例态，隔离边界在 Redis 连接与装配，不在 pool。
 * - 上游数据面用真实现而非桩：熔断读/写走 PG scheduling_breakers（SchedulingBreakerStore）、
 *   模型封锁走 scheduling_model_blocks（ModelBlockStore），使跨副本可见性测试的是真实
 *   持久层而非测试桩；健康 Pod 集合注入两个副本的 POD_ID（副本各自上报自己的 Pod）。
 *
 * 四个场景（brief Step 1 逐条）：
 * 1. 粘滞跨副本：副本 A 的 StickyManager bind → 副本 B 的 dispatchRound 命中同一身份
 *    （Fake agent 记录的 identityId 即绑定身份，携带原上游会话号，不发生重绑定）。
 * 2. 并发单名额：max_concurrency=1，两副本同时 dispatchRound 同一模型 → 恰一 completed
 *    一 SchedulingUnavailableError，且败方 FakeSeatAgent.dispatchCalls 为空（2.4 铁律
 *    「拒绝发生在调用 agent 之前」在跨副本下成立）。
 *    断言顺序（评审修复）：先等败方拒绝、再等胜方挂起并放行结算，最后 allSettled 收尾——
 *    allSettled 要等胜方结算，而胜方唯一自行结算路径是 5 秒本地超时，先 allSettled 必败。
 * 3. 熔断跨副本：副本 A 触发 tos 403（FaultHandler.handle403）→ 副本 B 的
 *    CandidateSelector.select 立即为空（breaker active），且 Redis 状态 frozen。
 * 4. key 吊销跨副本：副本 A 经 PG update enabled=false 停用身份 → 副本 B 候选过滤即时排除。
 *
 * 铁律钉子：租约 field 恒为 store 服务端 randomUUID（本文件从不构造租约 field）；错误断言
 * 只认 SchedulingUnavailableError 实例类型（有意不是 AppError），draft 错误码零出现。
 */

/** 两个副本的 POD_ID（DispatchService 构造注入）；健康 Pod 集合含两者。 */
/** 最小合法 create 输入（本文件身份建档用，启用、无冷却、默认模型面）。 */
function minimalIdentityInput(identityId: string): PoolIdentityCreateInput {
  return {
    identityId,
    channel: 'channel2',
    projectRef: 'sample-ge-project',
    credentialRef: `k8s:secret/jupiter/ge-credentials/${identityId}`,
    allowedModels: ['gemini-2.5-pro'],
    maxConcurrency: 2,
  };
}

const POD_A = 'pod-replica-a';
const POD_B = 'pod-replica-b';

/** 固定调用方与请求模型。 */
const CALLER = 'new-api-1';
const MODEL = 'model-a';

/** SCAN 遍历并删除全部调度键（共享 Redis 键空间，任一连接删即可），用例间从空键空间开始。 */
async function deleteSchedulingKeys(redis: Pick<Redis, 'scan' | 'del'>): Promise<void> {
  let cursor = '0';
  do {
    const [next, keys] = await redis.scan(cursor, 'MATCH', `${SCHEDULING_KEY_PREFIX}*`, 'COUNT', 100);
    cursor = next;
    if (keys.length > 0) await redis.del(...keys);
  } while (cursor !== '0');
}

/**
 * 一个副本的独立装配：store 独占传入的 Redis 连接，PG 仓库共享外层 pool。
 * agent 随用例而异，DispatchService 在用例内经 buildService 装配。
 */
interface ReplicaHarness {
  readonly podId: string;
  readonly store: IdentityStateStore;
  readonly sticky: StickyManager;
  readonly selector: CandidateSelector;
  readonly identities: IdentityRepository;
  readonly events: SchedulingEventRepository;
  readonly breakers: SchedulingBreakerStore;
  readonly faultHandler: FaultHandler;
}

/** 装配一个副本：全部新实例（store 独占 redis 连接），PG 面共享 pool。 */
function buildReplica(podId: string, redis: Redis, pool: Pool): ReplicaHarness {
  const store = new IdentityStateStore({ redis });
  const identities = new IdentityRepository(pool);
  const events = new SchedulingEventRepository(pool);
  const breakers = new SchedulingBreakerStore(pool);
  const modelBlocks = new ModelBlockStore(pool);
  const sticky = new StickyManager({ store, events });
  const selector = new CandidateSelector({
    identities,
    store,
    breakers,
    modelBlocks,
    // 健康 Pod 集合含两个副本：身份状态里的 pod 可能是任一副本写入，都不该判不健康。
    healthyPods: () => Promise.resolve(new Set([POD_A, POD_B])),
  });
  const faultHandler = new FaultHandler({ identities, store, events, breakers });
  return { podId, store, sticky, selector, identities, events, breakers, faultHandler };
}

/** 按副本装配 DispatchService（agent 脚本各用例不同，逐例新建）。 */
function buildService(replica: ReplicaHarness, agent: FakeSeatAgent): DispatchService {
  return new DispatchService({
    sticky: replica.sticky,
    selector: replica.selector,
    store: replica.store,
    identities: replica.identities,
    events: replica.events,
    agent,
    podId: replica.podId,
  });
}

/** 登记一条最小合法身份（pool_identities），默认全健康（启用、未冻结、无冷却、有余量）。 */
async function seedIdentity(
  replica: ReplicaHarness,
  identityId: string,
  overrides: Partial<PoolIdentityCreateInput> = {}
): Promise<void> {
  await replica.identities.create({
    identityId,
    channel: 'channel1',
    projectRef: 'proj-a',
    credentialRef: `k8s:secret/jupiter/credentials/${identityId}`,
    allowedModels: [MODEL],
    maxConcurrency: 2,
    ...overrides,
  });
}

/** 一次派发回合的最小请求：会话/关联/attempt 可覆盖，timeoutMs 给足 5s（本文件不测超时）。 */
function makeRoundReq(overrides: {
  sessionId: string;
  attemptId: string;
  correlationId?: string;
} & Partial<{ timeoutMs: number }>): {
  callerId: string;
  model: string;
  correlationId: string;
  session: ReturnType<typeof resolveSessionKey>;
  attemptId: string;
  timeoutMs: number;
} {
  return {
    callerId: CALLER,
    model: MODEL,
    correlationId: overrides.correlationId ?? overrides.attemptId,
    session: resolveSessionKey({ callerId: CALLER, sessionId: overrides.sessionId }),
    attemptId: overrides.attemptId,
    timeoutMs: overrides.timeoutMs ?? 5_000,
  };
}

function isFulfilled(r: PromiseSettledResult<DispatchOutcome>): r is PromiseFulfilledResult<DispatchOutcome> {
  return r.status === 'fulfilled';
}

function isRejected(r: PromiseSettledResult<DispatchOutcome>): r is PromiseRejectedResult {
  return r.status === 'rejected';
}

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

describe('双副本一致性（两个独立装配共享同 PG/Redis，FakeSeatAgent 注入）', () => {
  let admin: PgAdminClient;
  let pool: Pool;
  let redisA: Redis;
  let redisB: Redis;
  let replicaA: ReplicaHarness;
  let replicaB: ReplicaHarness;

  beforeAll(async () => {
    const databaseUrl = integrationDatabaseUrl();
    admin = await createAdminClient(databaseUrl);
    await dropSeatControlSchema(admin);
    await runMigrations({ databaseUrl });
    pool = await createDb({ databaseUrl });
    // 两个 store 实例 = 两条独立 ioredis 连接（identity-state-store 实例级互斥契约铁律）。
    redisA = new Redis(integrationRedisUrl());
    redisB = new Redis(integrationRedisUrl());
    replicaA = buildReplica(POD_A, redisA, pool);
    replicaB = buildReplica(POD_B, redisB, pool);
  });

  beforeEach(async () => {
    await truncateSchedulingTables(admin);
    await deleteSchedulingKeys(redisA);
  });

  afterAll(async () => {
    // beforeAll 中途抛错时部分资源未创建：全部加 undefined 防护，避免 afterAll 添噪。
    await redisA?.quit();
    await redisB?.quit();
    if (pool !== undefined) await closeDb(pool);
    if (admin !== undefined) await admin.end();
  });

  it('粘滞跨副本：副本 A bind → 副本 B dispatchRound 命中同一身份', async () => {
    // 字典序更大的 agy-zzz 被绑定：若副本 B 不读共享绑定而按候选序，会错派 agy-aaa。
    await seedIdentity(replicaA, 'agy-aaa');
    await seedIdentity(replicaA, 'agy-zzz');
    const key = resolveSessionKey({ callerId: CALLER, sessionId: 'sess-cross' });
    await replicaA.sticky.bind(key, 'agy-zzz', 'acp-existing', { reason: 'first_dispatch', callerId: CALLER });

    // 副本 B 经自己的 Redis 连接读到同一绑定（跨副本可见性的直接证据）。
    await expect(replicaB.sticky.resolveBinding(key)).resolves.toMatchObject({
      identityId: 'agy-zzz',
      upstreamSessionId: 'acp-existing',
    });

    const agentB = new FakeSeatAgent([{ ok: true, attemptRef: 'att-cross-b', upstreamSessionId: 'acp-existing' }]);
    const outcome = await buildService(replicaB, agentB).dispatchRound(makeRoundReq({
      sessionId: 'sess-cross',
      attemptId: 'att-cross-b',
      correlationId: 'corr-cross-b',
    }));

    expect(outcome.status).toBe('completed');
    expect(outcome.identityId).toBe('agy-zzz');
    expect(outcome.upstreamSessionId).toBe('acp-existing');
    // Fake agent 记录的 identityId 即绑定身份，且携带原上游会话号续会话。
    expect(agentB.dispatchCalls).toHaveLength(1);
    expect(agentB.dispatchCalls[0]?.identityId).toBe('agy-zzz');
    expect(agentB.dispatchCalls[0]?.upstreamSessionId).toBe('acp-existing');
    // 绑定身份仍可选：粘滞命中不重写绑定，无 sticky_rebind 事件。
    await expect(replicaB.events.list({ kind: 'sticky_rebind', limit: 10, offset: 0 })).resolves.toMatchObject({
      total: 0,
    });
  });

  it('并发单名额：max=1 两副本同时 dispatchRound → 恰一 completed 一 unavailable，败方 agent 零调用', async () => {
    await seedIdentity(replicaA, 'agy-solo', { maxConcurrency: 1 });
    const agentA = new FakeSeatAgent([PENDING_DISPATCH]);
    const agentB = new FakeSeatAgent([PENDING_DISPATCH]);
    const roundA = buildService(replicaA, agentA).dispatchRound(makeRoundReq({
      sessionId: 'sess-race-a',
      attemptId: 'att-race-a',
      correlationId: 'corr-race-a',
    }));
    const roundB = buildService(replicaB, agentB).dispatchRound(makeRoundReq({
      sessionId: 'sess-race-b',
      attemptId: 'att-race-b',
      correlationId: 'corr-race-b',
    }));

    // 同时开跑。结算顺序（评审修复）：Promise.allSettled 必须等胜方结算，而胜方派发挂在
    // PENDING_DISPATCH 上、唯一自行结算路径是 5 秒本地超时（会以 timeout 收尾并释放租约），
    // 先 allSettled 必败——故先只等第一笔拒绝（败方），此时胜方仍挂起、租约在持。
    const loserReason = await new Promise<unknown>((resolve) => {
      roundA.catch(resolve);
      roundB.catch(resolve);
    });
    expect(loserReason).toBeInstanceOf(SchedulingUnavailableError);
    expect((loserReason as SchedulingUnavailableError).retryAfterSeconds).toBe(30);

    // 等胜方真正挂起再断言状态：agent.dispatch 在 CAS busy 之后才发生，出现挂起派发即
    // busy 已写（败方拒绝与胜方 CAS busy 之间无先后保证，直接断 busy 有竞态）。恰一个
    // agent 有挂起派发，另一个零调用——2.4 铁律「拒绝发生在调用 agent 之前」在跨副本竞抢下成立。
    await waitFor(async () => agentA.pendingDispatches.length + agentB.pendingDispatches.length === 1);
    const agents = [agentA, agentB];
    const winnerAgent = agents.find((agent) => agent.pendingDispatches.length === 1)!;
    const loserAgent = agents.find((agent) => agent !== winnerAgent)!;
    expect(loserAgent.dispatchCalls).toHaveLength(0);
    expect(loserAgent.cancelCalls).toHaveLength(0);
    const winnerReplica = winnerAgent === agentA ? replicaA : replicaB;

    // 胜方：唯一存活租约在手，状态 busy（pod=胜方 POD_ID）。
    expect(winnerAgent.dispatchCalls).toHaveLength(1);
    expect(winnerAgent.dispatchCalls[0]?.identityId).toBe('agy-solo');
    await expect(winnerReplica.store.countInflight('agy-solo')).resolves.toBe(1);
    await expect(winnerReplica.store.getState('agy-solo')).resolves.toMatchObject({
      state: 'busy',
      pod: winnerReplica.podId,
    });
    // 另一副本的 store（另一条 Redis 连接）读到同一租约事实：跨连接计数一致。
    const otherReplica = winnerReplica === replicaA ? replicaB : replicaA;
    await expect(otherReplica.store.countInflight('agy-solo')).resolves.toBe(1);

    // 放行胜方挂起派发 → 以 completed 结算（不等 5 秒本地超时）。
    const pending = winnerAgent.pendingDispatches[0];
    const winnerAttemptId = winnerAgent.dispatchCalls[0]?.attemptId;
    expect(pending).toBeDefined();
    expect(winnerAttemptId).toBeDefined();
    pending!.resolve({ ok: true, attemptRef: winnerAttemptId!, upstreamSessionId: 'acp-race' });

    // 收尾：恰一 fulfilled 一 rejected；胜方 completed，租约归零、状态回 warm_idle（pod 沿用胜方）。
    const results = await Promise.allSettled([roundA, roundB]);
    expect(results.filter(isFulfilled)).toHaveLength(1);
    expect(results.filter(isRejected)).toHaveLength(1);
    const winnerOutcome = results.find(isFulfilled)!.value;
    expect(winnerOutcome.status).toBe('completed');
    expect(winnerOutcome.identityId).toBe('agy-solo');
    await expect(winnerReplica.store.countInflight('agy-solo')).resolves.toBe(0);
    await expect(winnerReplica.store.getState('agy-solo')).resolves.toMatchObject({
      state: 'warm_idle',
      pod: winnerReplica.podId,
    });
  });

  it('熔断跨副本：副本 A tos 403 冻结 → 副本 B select 立即为空 + breaker active + Redis frozen', async () => {
    // 唯一身份挂 channel2（tos_403 冻结的通道）：冻结后副本 B 候选应为空。
    await seedIdentity(replicaA, 'agy-tos', { channel: 'channel2' });
    const agentB = new FakeSeatAgent([]);

    const outcome = await replicaA.faultHandler.handle403('agy-tos', 'tos_403', {
      correlationId: 'corr-tos-a',
      actor: 'fault-test',
    });
    expect(outcome).toBe('frozen_channel');

    // PG 权威标记 + 熔断闸 active（副本 B 的读面：同一 pool、自己的仓库实例）。
    await expect(replicaB.identities.findById('agy-tos')).resolves.toMatchObject({ tosFrozen: true });
    await expect(replicaB.breakers.isBreaked('channel:channel2')).resolves.toBe(true);
    // Redis 运行期视图（副本 B 自己的连接读）：frozen 且 pod 清空。
    await expect(replicaB.store.getState('agy-tos')).resolves.toMatchObject({ state: 'frozen', pod: null });
    // 审计事件已落：channel_frozen（熔断存储经事件仓库写入）。
    await expect(replicaB.events.list({ kind: 'channel_frozen', limit: 10, offset: 0 })).resolves.toMatchObject({
      total: 1,
    });

    // 副本 B 候选过滤立即为空：唯一身份被 channel_breaked 排除（熔断全局闸先于逐身份规则）。
    const selection = await replicaB.selector.select({ model: MODEL });
    expect(selection.candidates).toEqual([]);
    expect(selection.excluded).toEqual([{ identityId: 'agy-tos', reason: 'channel_breaked' }]);

    // 端到端钉子：副本 B dispatchRound 同样拒绝且 agent 零调用（2.4 铁律）。
    let error: unknown;
    try {
      await buildService(replicaB, agentB).dispatchRound(makeRoundReq({
        sessionId: 'sess-breaker-b',
        attemptId: 'att-breaker-b',
        correlationId: 'corr-breaker-b',
      }));
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(SchedulingUnavailableError);
    expect(agentB.dispatchCalls).toHaveLength(0);
    expect(agentB.cancelCalls).toHaveLength(0);
    // 排除名单无任何冷却截止（channel_breaked 不带截止）：retryAfter 取兜底 30s。
    expect((error as SchedulingUnavailableError).retryAfterSeconds).toBe(30);
  });

  it('key 吊销跨副本：副本 A enabled=false → 副本 B 候选过滤即时排除', async () => {
    await seedIdentity(replicaA, 'agy-revoke');
    // 吊销前基线：副本 B 候选含该身份（之后的排除确因吊销，而非种子状态）。
    const before = await replicaB.selector.select({ model: MODEL });
    expect(before.candidates.map((record) => record.identityId)).toEqual(['agy-revoke']);
    expect(before.excluded).toEqual([]);

    const agentB = new FakeSeatAgent([]);
    // 副本 A 经 PG update 停用身份（管理停用的持久权威路径，一期无物理删除）。
    const updated = await replicaA.identities.update('agy-revoke', { enabled: false });
    expect(updated?.enabled).toBe(false);

    // 副本 B 立即排除：候选过滤直接读共享 PG，无本地缓存可滞后。
    const after = await replicaB.selector.select({ model: MODEL });
    expect(after.candidates).toEqual([]);
    expect(after.excluded).toEqual([{ identityId: 'agy-revoke', reason: 'disabled' }]);

    // 端到端钉子：副本 B dispatchRound 拒绝且 agent 零调用（2.4 铁律）。
    let error: unknown;
    try {
      await buildService(replicaB, agentB).dispatchRound(makeRoundReq({
        sessionId: 'sess-revoke-b',
        attemptId: 'att-revoke-b',
        correlationId: 'corr-revoke-b',
      }));
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(SchedulingUnavailableError);
    expect(agentB.dispatchCalls).toHaveLength(0);
    expect(agentB.cancelCalls).toHaveLength(0);
  });
});

describe('两副本并发对账的终态一致性（真实 PG + Redis，harden-dispatch-state-machine 5.3）', () => {
  let adminReconcile: PgAdminClient;
  let poolReconcile: Pool;
  let redisRA: Redis;
  let redisRB: Redis;
  let identitiesReconcile: IdentityRepository;
  let storeRA: IdentityStateStore;
  let storeRB: IdentityStateStore;
  let reconcilerA: StateReconciler;
  let reconcilerB: StateReconciler;

  beforeAll(async () => {
    const databaseUrl = integrationDatabaseUrl();
    adminReconcile = await createAdminClient(databaseUrl);
    await dropSeatControlSchema(adminReconcile);
    await runMigrations({ databaseUrl });
    poolReconcile = await createDb({ databaseUrl });
    identitiesReconcile = new IdentityRepository(poolReconcile);
    // 两个 store 实例两条独立连接（实例级互斥契约）；对账循环各自再带一条 SCAN/DEL 句柄。
    redisRA = new Redis(integrationRedisUrl());
    redisRB = new Redis(integrationRedisUrl());
    storeRA = new IdentityStateStore({ redis: redisRA });
    storeRB = new IdentityStateStore({ redis: redisRB });
    reconcilerA = new StateReconciler({
      identities: identitiesReconcile,
      policy: new PolicyRepository(poolReconcile),
      store: storeRA,
      redis: new Redis(integrationRedisUrl()),
    });
    reconcilerB = new StateReconciler({
      identities: identitiesReconcile,
      policy: new PolicyRepository(poolReconcile),
      store: storeRB,
      redis: new Redis(integrationRedisUrl()),
    });
  });

  beforeEach(async () => {
    await truncateSchedulingTables(adminReconcile);
    await deleteSchedulingKeys(redisRA);
    await deleteSchedulingKeys(redisRB);
  });

  afterAll(async () => {
    await redisRA?.quit();
    await redisRB?.quit();
    if (poolReconcile !== undefined) await closeDb(poolReconcile);
    await adminReconcile?.end();
  });

  it('并发对账：身份不被重复破坏、代次单调、终态合法（reserve 必无主）', async () => {
    const initialGeneration = 3;
    for (const identityId of ['agy-rec-a', 'agy-rec-b']) {
      await identitiesReconcile.create(minimalIdentityInput(identityId));
    }
    // 各挂一个 busy 归属：A 归属 pod-replica-a，B 归属 pod-replica-b。
    await storeRA.setState('agy-rec-a', {
      state: 'busy',
      pod: 'pod-replica-a',
      generation: initialGeneration,
      updatedAtMs: 1_700_000_000_000,
    });
    await storeRA.setState('agy-rec-b', {
      state: 'busy',
      pod: 'pod-replica-b',
      generation: initialGeneration,
      updatedAtMs: 1_700_000_000_000,
    });

    // 两副本并发对账：A 只信 pod-replica-a，B 只信 pod-replica-b——互认对方为死节点。
    const [reportA, reportB] = await Promise.all([
      reconcilerA.reconcile(Date.now(), { healthyPods: new Set(['pod-replica-a']) }),
      reconcilerB.reconcile(Date.now(), { healthyPods: new Set(['pod-replica-b']) }),
    ]);

    // 两副本各重置一个「对方」归属（幂等收敛：谁读到零租约谁写，终态一致）。
    expect(reportA.deadPodResets + reportB.deadPodResets).toBeGreaterThanOrEqual(1);
    for (const identityId of ['agy-rec-a', 'agy-rec-b']) {
      // 两个视角各读一次：跨连接读到的终态必须一致且合法。
      const viaA = await storeRA.getState(identityId);
      const viaB = await storeRB.getState(identityId);
      expect(viaA).toEqual(viaB);
      expect(viaA).not.toBeNull();
      const state = viaA?.state;
      expect(['reserve', 'cold', 'warm_idle', 'busy', 'rate_limited', 'cooldown', 'frozen']).toContain(state);
      // 代次单调：不早于并发对账前的代次（重置写 +1，无写入保持原值）。
      expect(viaA?.generation ?? 0).toBeGreaterThanOrEqual(initialGeneration);
      // 无主化终态必须真的无主（reserve 携带 pod 归属即破坏可派发语义）。
      if (state === 'reserve') expect(viaA?.pod).toBeNull();
    }
  });
});
