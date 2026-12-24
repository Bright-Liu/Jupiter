import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Redis } from 'ioredis';
import { type Client as PgAdminClient, type Pool } from 'pg';
import { Registry } from 'prom-client';

import type { IdentityState } from '@jupiter/contracts';

import { closeDb, createDb } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import { IdentityRepository, type PoolIdentityCreateInput } from '../../src/scheduling/identity-repository.js';
import {
  IdentityStateStore,
  SCHEDULING_KEY_PREFIX,
  type IdentityStateEntry,
} from '../../src/scheduling/identity-state-store.js';
import { FaultHandler } from '../../src/scheduling/fault-handler.js';
import { SchedulingBreakerStore } from '../../src/scheduling/breaker-store.js';
import { SchedulingEventRepository, type SchedulingEventRecord } from '../../src/scheduling/scheduling-event-repository.js';
import { SchedulingMetrics } from '../../src/scheduling/scheduling-metrics.js';
import {
  createAdminClient,
  dropSeatControlSchema,
  integrationDatabaseUrl,
  integrationRedisUrl,
  truncateSchedulingTables,
} from './support.js';

/**
 * SchedulingMetrics 集成测试（tasks.md 3.3 / brief Task 9 Step 1 三组断言）。
 *
 * 执行状态 DEFERRED（2026-12-24 本地资源裁定）：本文件需要真实 PostgreSQL + Redis，
 * 本地容器验证移至真机环境统一执行，本地权威验证只有 npm test（unit）与
 * npm run typecheck（同目录 unit 测试 scheduling-metrics.test.ts 用桩数据面覆盖
 * 聚合与计数逻辑）。运行前置与其余集成测试一致：`docker compose up -d` 后以
 * DATABASE_URL / REDIS_URL 提供连接串。
 *
 * 覆盖面（brief Step 1 逐条）：
 * - gauge 聚合：reserve/cooldown/frozen mixed 状态 → observeIdentityStates 后
 *   jupiter_identity_state_count 各 state 值正确（frozen=2，其余 state=0）。
 * - 拒绝计数：jupiter_identity_rejections_total 按 identity_id+reason 累加；
 *   另经真实 FaultHandler 注入（IdentityRejectionMetrics 接口）验证 quota 429 路径递增。
 * - 事件白名单：freeze/restore 经 SchedulingBreakerStore 真实落 PG 的
 *   channel_frozen / pool_breaked / channel_restored 事件，JSON 序列化后不含
 *   credential/token/secret 子串，且 actor / correlation_id / before_state / after_state 在场。
 */

/** 固定基准时间（毫秒），时间推演基于它，避免依赖 Date.now 造成断言不稳定。 */
const T0 = 1_700_000_000_000;

/** 凭据红线子串：任何事件 JSON 序列化结果都不得包含（大小写不敏感检查）。 */
const FORBIDDEN_SUBSTRINGS = ['credential', 'token', 'secret'] as const;

/** 构造一条完整合法的身份状态条目（默认占 pod-a、代次 1）。 */
function makeEntry(state: IdentityState, overrides: Partial<IdentityStateEntry> = {}): IdentityStateEntry {
  return { state, pod: 'pod-a', generation: 1, updatedAtMs: T0, ...overrides };
}

/** 登记一条最小合法身份（pool_identities），可选覆盖字段。 */
async function seedIdentity(
  identities: IdentityRepository,
  identityId: string,
  overrides: Partial<PoolIdentityCreateInput> = {}
): Promise<void> {
  await identities.create({
    identityId,
    channel: 'channel1',
    projectRef: 'proj-a',
    credentialRef: 'cred-ref-a',
    allowedModels: ['model-a'],
    maxConcurrency: 2,
    ...overrides,
  });
}

/** 读取某指标在指定标签组合下的当前值；不存在该序列时按 0 处理。 */
async function seriesValue(
  registry: Registry,
  name: string,
  labels: Record<string, string>
): Promise<number> {
  const metric = registry.getSingleMetric(name);
  if (!metric) return 0;
  const values = (await metric.get()).values;
  const hit = values.find((v) =>
    Object.entries(labels).every(([key, expected]) => v.labels[key] === expected)
  );
  return hit?.value ?? 0;
}

/** 事件记录的凭据红线断言：整条记录 JSON 序列化后不含禁用子串。 */
function expectNoCredentialSubstrings(event: SchedulingEventRecord): void {
  const serialized = JSON.stringify(event).toLowerCase();
  for (const fragment of FORBIDDEN_SUBSTRINGS) {
    expect(serialized, `event ${event.eventId} (${event.kind}) must not contain "${fragment}"`).not.toContain(
      fragment
    );
  }
}

/** 事件审计四字段在场断言（brief：actor、correlation_id、before_state、after_state）。 */
function expectAuditFieldsPresent(
  event: SchedulingEventRecord,
  expected: { actor: string; correlationId: string; beforeState: string; afterState: string }
): void {
  expect(event.actor).toBe(expected.actor);
  expect(event.correlationId).toBe(expected.correlationId);
  expect(event.beforeState).toBe(expected.beforeState);
  expect(event.afterState).toBe(expected.afterState);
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

describe('SchedulingMetrics（真实 PostgreSQL + Redis）', () => {
  let admin: PgAdminClient;
  let pool: Pool;
  let redis: Redis;
  let identities: IdentityRepository;
  let store: IdentityStateStore;
  let events: SchedulingEventRepository;
  /** 注入 SchedulingMetrics 的独立注册表：测试直接读它断言序列值。 */
  let registry: Registry;
  let metrics: SchedulingMetrics;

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
    // 指标实例每用例重建：counter 是累加语义，共享实例会让断言依赖用例顺序。
    registry = new Registry();
    metrics = new SchedulingMetrics({ registry, identities, store, events });
  });

  afterAll(async () => {
    await closeDb(pool);
    await admin.end();
    await redis.quit();
  });

  it('gauge 聚合：reserve×1/cooldown×1/frozen×2 → 各 state 值正确，其余 state=0', async () => {
    await seedIdentity(identities, 'agy-reserve');
    await seedIdentity(identities, 'agy-cooldown');
    await seedIdentity(identities, 'agy-frozen-1');
    await seedIdentity(identities, 'agy-frozen-2');
    await store.setState('agy-reserve', makeEntry('reserve'));
    await store.setState('agy-cooldown', makeEntry('cooldown'));
    await store.setState('agy-frozen-1', makeEntry('frozen'));
    await store.setState('agy-frozen-2', makeEntry('frozen', { generation: 2 }));

    await metrics.observeIdentityStates();

    expect(await seriesValue(registry, 'jupiter_identity_state_count', { state: 'reserve' })).toBe(1);
    expect(await seriesValue(registry, 'jupiter_identity_state_count', { state: 'cooldown' })).toBe(1);
    expect(await seriesValue(registry, 'jupiter_identity_state_count', { state: 'frozen' })).toBe(2);
    expect(await seriesValue(registry, 'jupiter_identity_state_count', { state: 'cold' })).toBe(0);
    expect(await seriesValue(registry, 'jupiter_identity_state_count', { state: 'warm_idle' })).toBe(0);
    expect(await seriesValue(registry, 'jupiter_identity_state_count', { state: 'busy' })).toBe(0);
    expect(await seriesValue(registry, 'jupiter_identity_state_count', { state: 'rate_limited' })).toBe(0);
  });

  it('拒绝计数：按 identity_id+reason 累加，且经真实 FaultHandler 注入的 quota 429 路径递增', async () => {
    // 直连递增：'403' 与 '429' 各自按身份累加。
    metrics.incIdentityRejection('agy-direct-a', '403');
    metrics.incIdentityRejection('agy-direct-a', '403');
    metrics.incIdentityRejection('agy-direct-b', '429');

    // 消费方接线验证：真实 FaultHandler 持真实 SchedulingMetrics（IdentityRejectionMetrics
    // 注入接口），quota_429 一次判完路径递增 reason='429'。
    await seedIdentity(identities, 'agy-quota');
    const handler = new FaultHandler({ identities, store, events, metrics });
    const outcome = await handler.handle429('agy-quota', 'quota_429', { nowMs: T0 });
    expect(outcome).toBe('exhausted');

    expect(
      await seriesValue(registry, 'jupiter_identity_rejections_total', {
        identity_id: 'agy-direct-a',
        reason: '403',
      })
    ).toBe(2);
    expect(
      await seriesValue(registry, 'jupiter_identity_rejections_total', {
        identity_id: 'agy-direct-b',
        reason: '429',
      })
    ).toBe(1);
    expect(
      await seriesValue(registry, 'jupiter_identity_rejections_total', {
        identity_id: 'agy-quota',
        reason: '429',
      })
    ).toBe(1);
  });

  it('事件白名单：freeze/restore 三种事件落 PG，无凭据子串且 actor/correlation_id/前后状态在场', async () => {
    const breakers = new SchedulingBreakerStore(pool);

    // 通道冻结（tos_403 引发）与整池熔断（hv 多身份引发）各一条。
    await breakers.freeze('channel:channel2', {
      reasonClass: 'tos_403',
      correlationId: 'corr-t9-freeze',
      actor: 'fault-handler',
    });
    await breakers.freeze('pool', {
      reasonClass: 'human_verification_403',
      correlationId: 'corr-t9-pool',
      actor: 'fault-handler',
    });
    // 人工恢复：actor 必填（恢复是显式人工动作）。
    const restored = await breakers.restore('channel:channel2', {
      actor: 'ops-admin',
      correlationId: 'corr-t9-restore',
      sourceIp: '10.0.0.9',
    });
    expect(restored).toBe(true);

    // kind=channel_frozen：前后状态取熔断器自身 active/inactive 文本。
    const frozen = await events.list({ kind: 'channel_frozen', limit: 10, offset: 0 });
    expect(frozen.total).toBe(1);
    expectAuditFieldsPresent(frozen.events[0]!, {
      actor: 'fault-handler',
      correlationId: 'corr-t9-freeze',
      beforeState: 'inactive',
      afterState: 'active',
    });
    expect(frozen.events[0]!.details).toMatchObject({ scope: 'channel:channel2', reasonClass: 'tos_403' });

    // kind=pool_breaked：整池熔断事件同四字段在场。
    const poolBreaked = await events.list({ kind: 'pool_breaked', limit: 10, offset: 0 });
    expect(poolBreaked.total).toBe(1);
    expectAuditFieldsPresent(poolBreaked.events[0]!, {
      actor: 'fault-handler',
      correlationId: 'corr-t9-pool',
      beforeState: 'inactive',
      afterState: 'active',
    });
    expect(poolBreaked.events[0]!.details).toMatchObject({ scope: 'pool' });

    // kind=channel_restored：恢复事件 before=active / after=inactive，actor=恢复人。
    const channelRestored = await events.list({ kind: 'channel_restored', limit: 10, offset: 0 });
    expect(channelRestored.total).toBe(1);
    expectAuditFieldsPresent(channelRestored.events[0]!, {
      actor: 'ops-admin',
      correlationId: 'corr-t9-restore',
      beforeState: 'active',
      afterState: 'inactive',
    });

    // 凭据红线：本用例产出的全部事件（不限 kind）JSON 序列化后均不含禁用子串。
    const all = await events.list({ limit: 100, offset: 0 });
    expect(all.total).toBe(3);
    for (const event of all.events) {
      expectNoCredentialSubstrings(event);
    }
  });
});
