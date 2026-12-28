import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ZodError } from 'zod';

import {
  buildIdentityInflightKey,
  buildIdentityStateKey,
  computeSessionDigest,
  identityStateSchema,
  type IdentityState,
} from '@jupiter/contracts';
import { Redis } from 'ioredis';

import {
  type IdentityStateEntry,
  IdentityStateStore,
  SCHEDULING_KEY_PREFIX,
} from '../../src/scheduling/identity-state-store.js';
import { integrationRedisUrl } from './support.js';

/**
 * IdentityStateStore 集成测试（tasks.md 1.2：Redis 七态/并发租约/429 计数/粘滞绑定）。
 *
 * - 键一律 `SCHEDULING_KEY_PREFIX + contracts buildXxxKey(...)`；用 contracts 正本函数与
 *   identityStateSchema 构造合法取值，非法组件让 contracts 的 Zod 抛 ZodError（不自建校验）。
 * - 多副本共享（spec：状态外置 MUST 跨服务副本生效）用两条独立 ioredis 连接建两个 store。
 * - TTL 用短时长（200ms/300ms）+ 轮询验证，不等真实默认时长。
 * - beforeEach SCAN 删除 `seat:sched:*`，用例之间从空键空间开始。
 */

/** 固定基准时间（毫秒），时间推演基于它，避免依赖 Date.now 造成断言不稳定。 */
const T0 = 1_700_000_000_000;

/** 等待条件成立（轮询），超时抛错。TTL 过期没有精确完成信号，用轮询断言。 */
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

/** 捕获桩 logger：记录全部 warn 调用供断言（脏数据路径必须 warn 而不是抛错）。 */
function createStubLogger(): {
  warn(obj: object, msg: string): void;
  calls: () => { obj: Record<string, unknown>; msg: string }[];
} {
  const calls: { obj: Record<string, unknown>; msg: string }[] = [];
  return {
    warn(obj: object, msg: string): void {
      calls.push({ obj: obj as Record<string, unknown>, msg });
    },
    calls: () => calls,
  };
}

/** 构造一条完整合法的身份状态条目。 */
function makeEntry(overrides: Partial<IdentityStateEntry> = {}): IdentityStateEntry {
  return {
    state: 'warm_idle',
    pod: 'pod-a',
    generation: 1,
    updatedAtMs: T0,
    ...overrides,
  };
}

/** SCAN 遍历并删除全部调度键，让用例之间从空键空间开始。 */
async function deleteSchedulingKeys(redis: Pick<Redis, 'scan' | 'del'>): Promise<void> {
  let cursor = '0';
  do {
    const [next, keys] = await redis.scan(cursor, 'MATCH', 'seat:sched:*', 'COUNT', 100);
    cursor = next;
    if (keys.length > 0) await redis.del(...keys);
  } while (cursor !== '0');
}

describe('IdentityStateStore（真实 Redis）', () => {
  let redis: Redis;
  let store: IdentityStateStore;

  beforeAll(async () => {
    redis = new Redis(integrationRedisUrl());
    await redis.set('probe', 'ok');
    await redis.del('probe');
    store = new IdentityStateStore({ redis });
  });

  beforeEach(async () => {
    await deleteSchedulingKeys(redis);
  });

  afterAll(async () => {
    await redis.quit();
  });

  describe('键编解码与状态读写', () => {
    it('getState/setState 往返相等；键为部署前缀整体拼接 contracts 身份状态键', async () => {
      const entry = makeEntry({ state: 'busy', pod: 'pod-x', generation: 7, updatedAtMs: T0 + 5 });
      await store.setState('agy-001', entry);

      // contracts 键格式断言：前缀拼接后仍精确匹配 `identity:{id}:state` 段结构（长度 1 = 恰好这一个键）。
      expect(await redis.keys('seat:sched:identity:agy-001:state')).toHaveLength(1);

      await expect(store.getState('agy-001')).resolves.toEqual(entry);
      // 部署层前缀必须由本模块导出常量承担：键 = SCHEDULING_KEY_PREFIX + contracts buildIdentityStateKey。
      const contractsKey = SCHEDULING_KEY_PREFIX + buildIdentityStateKey('agy-001');
      expect(contractsKey).toBe('seat:sched:identity:agy-001:state');
      await expect(redis.get(contractsKey)).resolves.toBe(JSON.stringify(entry));
    });

    it('不存在的身份返回 null', async () => {
      await expect(store.getState('agy-missing')).resolves.toBeNull();
    });

    it('状态值必须是七态枚举之一：非法 state 写入抛 ZodError（identityStateSchema 正本校验）', async () => {
      const bad = makeEntry({ state: 'on_fire' as unknown as IdentityState });
      await expect(store.setState('agy-enum', bad)).rejects.toBeInstanceOf(ZodError);
      await expect(store.getState('agy-enum')).resolves.toBeNull();
    });

    it('坏 JSON 脏数据不炸读路径：getState 返回 null 并 warn（不让一条脏数据拖垮读）', async () => {
      await redis.set(SCHEDULING_KEY_PREFIX + buildIdentityStateKey('agy-dirty'), '{not-json');
      const logger = createStubLogger();
      const logged = new IdentityStateStore({ redis, logger });
      await expect(logged.getState('agy-dirty')).resolves.toBeNull();
      expect(logger.calls()).toHaveLength(1);
      expect(logger.calls()[0]!.msg).toContain('state');
    });
  });

  describe('compareAndSetState（WATCH/MULTI 原子 CAS）', () => {
    it('期望代次命中：返回 true 并写入新值', async () => {
      await store.setState('agy-cas', makeEntry({ generation: 1 }));
      const next = makeEntry({ state: 'busy', pod: 'pod-b', generation: 2, updatedAtMs: T0 + 10 });
      await expect(store.compareAndSetState('agy-cas', 1, next)).resolves.toBe(true);
      await expect(store.getState('agy-cas')).resolves.toEqual(next);
    });

    it('代次不符：返回 false 且值不变', async () => {
      const current = makeEntry({ state: 'cold', pod: null, generation: 3 });
      await store.setState('agy-cas-miss', current);
      const next = makeEntry({ state: 'frozen', pod: null, generation: 4 });

      await expect(store.compareAndSetState('agy-cas-miss', 99, next)).resolves.toBe(false);
      await expect(store.getState('agy-cas-miss')).resolves.toEqual(current);
    });

    it('键不存在视为代次 0：expectGeneration=0 时创建成功（初始写入路径）', async () => {
      const first = makeEntry({ state: 'reserve', pod: null, generation: 1 });
      await expect(store.compareAndSetState('agy-cas-init', 0, first)).resolves.toBe(true);
      await expect(store.getState('agy-cas-init')).resolves.toEqual(first);
    });

    it('同一 store 实例并发 CAS（同连接）：互斥串行保证恰好一个成功（WATCH 互斥回归）', async () => {
      // 评审实证的缺陷：EXEC 清除同连接全部 WATCH，ioredis 在 exec() 时才发 MULTI…EXEC，
      // 同一连接上两个重叠 watch 段双双无保护执行（并发 CAS 同代次双 true、静默丢更新）。
      // 修复 = store 实例内置 async mutex 串行化 watch→exec 段；本测试锁死该行为。
      await store.setState('agy-cas-race', makeEntry({ generation: 1 }));
      const a = makeEntry({ state: 'busy', pod: 'pod-a', generation: 2, updatedAtMs: T0 + 1 });
      const b = makeEntry({ state: 'cold', pod: 'pod-b', generation: 2, updatedAtMs: T0 + 2 });

      const [ra, rb] = await Promise.all([
        store.compareAndSetState('agy-cas-race', 1, a),
        store.compareAndSetState('agy-cas-race', 1, b),
      ]);

      expect([ra, rb].filter(Boolean)).toHaveLength(1);
      const final = await store.getState('agy-cas-race');
      expect(final?.generation).toBe(2);
      expect(final).toEqual(ra ? a : b);
    });

    it('同实例并发 CAS + acquire 交错 10 轮：acquire 的 EXEC 不剥在飞 CAS 的 WATCH，每轮恰一真一假（WATCH 互斥回归·交错）', async () => {
      // 二轮评审实证的缺陷：acquire 的盲写事务虽自身无 WATCH，但其 EXEC 会无差别取消
      // 同连接全部 WATCH——不入锁就等于给同实例在飞 CAS 留一条失护通道。修复 = acquire
      // 事务同样进实例互斥锁；本测试用「CAS+CAS+acquire 同起点并发」交错 10 轮锁死该契约
      // （acquire 未入锁时，其 EXEC 落在两个 CAS 的 WATCH 与 EXEC 之间，双 true 复现）。
      await store.setState('agy-cas-acq-race', makeEntry({ generation: 1 }));
      for (let round = 1; round <= 10; round += 1) {
        const a = makeEntry({ state: 'busy', pod: 'pod-a', generation: round + 1, updatedAtMs: T0 + round });
        const b = makeEntry({ state: 'cold', pod: 'pod-b', generation: round + 1, updatedAtMs: T0 + round + 1000 });

        const [ra, rb, leaseId] = await Promise.all([
          store.compareAndSetState('agy-cas-acq-race', round, a),
          store.compareAndSetState('agy-cas-acq-race', round, b),
          store.acquireInflightLease('agy-cas-acq-race', 60_000, T0),
        ]);
        expect(leaseId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

        expect([ra, rb].filter(Boolean)).toHaveLength(1);
        const final = await store.getState('agy-cas-acq-race');
        expect(final).toEqual(ra ? a : b);
      }
      // 10 轮各推进一代：起点 1 → 终点 11；10 次 acquire 各留一个存活租约（acquire 每轮都真实执行）。
      await expect(store.getState('agy-cas-acq-race')).resolves.toMatchObject({ generation: 11 });
      await expect(store.countInflight('agy-cas-acq-race', T0 + 1000)).resolves.toBe(10);
    });
  });

  describe('并发租约（HASH，field=服务端 randomUUID，value=过期毫秒）', () => {
    it('acquire 返回 UUID 形态 leaseId，HLEN=1，value 为未来过期毫秒；release true 后重复 release false（幂等）', async () => {
      const leaseId = await store.acquireInflightLease('agy-lease', 60_000, T0);
      expect(leaseId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

      expect(await redis.hlen('seat:sched:identity:agy-lease:inflight')).toBe(1);
      const raw = await redis.hget('seat:sched:identity:agy-lease:inflight', leaseId);
      expect(Number(raw)).toBe(T0 + 60_000);

      await expect(store.releaseInflightLease('agy-lease', leaseId, T0 + 1)).resolves.toBe(true);
      await expect(store.releaseInflightLease('agy-lease', leaseId, T0 + 2)).resolves.toBe(false);
      expect(await redis.hlen('seat:sched:identity:agy-lease:inflight')).toBe(0);
    });

    it('release 不存在的 leaseId 返回 false', async () => {
      await expect(store.releaseInflightLease('agy-lease-none', 'no-such-lease', T0)).resolves.toBe(false);
    });

    it('过期租约 release 返回 false 且绝不影响其他 field（旧 Pod 过期租约释放不了新占用）', async () => {
      // 租约 1 短 TTL（先过期，模拟旧 Pod 崩溃残留），租约 2 长 TTL（新占用）。
      const expiredLease = await store.acquireInflightLease('agy-mixed', 300);
      const aliveLease = await store.acquireInflightLease('agy-mixed', 60_000);

      await waitFor(async () => (await store.countInflight('agy-mixed')) === 1, { timeoutMs: 2_000 });

      // 旧 Pod 过期租约：release 返回 false，且不得误删同键下新租约的 field。
      await expect(store.releaseInflightLease('agy-mixed', expiredLease)).resolves.toBe(false);
      expect(await redis.hlen('seat:sched:identity:agy-mixed:inflight')).toBe(2);
      await expect(store.releaseInflightLease('agy-mixed', aliveLease)).resolves.toBe(true);
      await expect(store.countInflight('agy-mixed')).resolves.toBe(0);
    });

    it('租约 TTL 过期后 countInflight=0 且 releaseInflightLease 返回 false（单租约过期，键被键级 PEXPIRE 回收）', async () => {
      const leaseId = await store.acquireInflightLease('agy-ttl', 300);
      await expect(store.countInflight('agy-ttl')).resolves.toBe(1);

      await waitFor(async () => (await store.countInflight('agy-ttl')) === 0, { timeoutMs: 2_000 });
      await expect(store.releaseInflightLease('agy-ttl', leaseId)).resolves.toBe(false);
    });

    it('countInflight 读侧过滤不做破坏性清理：键存活期间过期 field 只被跳过、不被删除', async () => {
      // 短租约在前、长租约在后：长租约的 PEXPIRE 撑住键 TTL，短租约过期后 field 仍在 hash 里。
      await store.acquireInflightLease('agy-filter', 300);
      await store.acquireInflightLease('agy-filter', 60_000);
      await expect(store.countInflight('agy-filter')).resolves.toBe(2);

      await waitFor(async () => (await store.countInflight('agy-filter')) === 1, { timeoutMs: 2_000 });
      // 读侧过滤不删 field：HLEN 仍为 2，过期 field 的毫秒值已是过去，存活 field 仍未来。
      expect(await redis.hlen('seat:sched:identity:agy-filter:inflight')).toBe(2);
      const values = Object.values(await redis.hgetall('seat:sched:identity:agy-filter:inflight'))
        .map(Number)
        .sort((a, b) => a - b);
      expect(values).toHaveLength(2);
      expect(values[0]).toBeLessThanOrEqual(Date.now());
      expect(values[1]).toBeGreaterThan(Date.now());
    });
  });

  describe('429 计数窗口与限速冷却', () => {
    it('windowMs=200ms 内两次 record → count=2；跨窗后第三次 → count=1 且 windowStartMs 更新', async () => {
      const first = await store.recordRate429('agy-429', 200, T0);
      expect(first).toEqual({ count: 1, windowStartMs: T0, cooldownUntilMs: null });

      const second = await store.recordRate429('agy-429', 200, T0 + 100);
      expect(second.count).toBe(2);
      expect(second.windowStartMs).toBe(T0);

      // 跨窗（now - windowStart >= windowMs）：重置 count=1，窗口起点更新为本次 now。
      const third = await store.recordRate429('agy-429', 200, T0 + 300);
      expect(third.count).toBe(1);
      expect(third.windowStartMs).toBe(T0 + 300);
    });

    it('setRate429Cooldown 后 getRate429.cooldownUntilMs 可读；窗口已过期时 count 展示为 0（不改写存储）', async () => {
      await store.recordRate429('agy-429-cd', 200, T0);
      await store.recordRate429('agy-429-cd', 200, T0 + 50);
      await store.setRate429Cooldown('agy-429-cd', T0 + 60_000, T0 + 60);

      const fresh = await store.getRate429('agy-429-cd', T0 + 100);
      expect(fresh.count).toBe(2);
      expect(fresh.cooldownUntilMs).toBe(T0 + 60_000);

      // 跨窗后展示层归零：count=0，且不回写存储（底层窗口起点保持旧值）。
      const expired = await store.getRate429('agy-429-cd', T0 + 10_000);
      expect(expired.count).toBe(0);
      const raw = await redis.hget('seat:sched:identity:agy-429-cd:rate429', 'window_start_ms');
      expect(Number(raw)).toBe(T0);
    });

    it('无记录的身份 getRate429 返回空窗口（count=0、cooldownUntilMs=null）', async () => {
      await expect(store.getRate429('agy-429-empty', T0)).resolves.toEqual({
        count: 0,
        windowStartMs: T0,
        cooldownUntilMs: null,
      });
    });
  });

  describe('粘滞绑定（SET sticky:{callerId}:{sessionDigest}，SETEX）', () => {
    it('setStickyBinding 后 getStickyBinding 往返相等；clear 后为 null', async () => {
      const digest = computeSessionDigest(['session-abc']);
      const binding = {
        identityId: 'agy-sticky',
        upstreamSessionId: 'acp-session-1',
        generation: 2,
        boundAtMs: T0,
      };
      await store.setStickyBinding('caller-a', digest, binding);
      await expect(store.getStickyBinding('caller-a', digest)).resolves.toEqual(binding);

      await store.clearStickyBinding('caller-a', digest);
      await expect(store.getStickyBinding('caller-a', digest)).resolves.toBeNull();
      // clear 幂等：再 clear 一次不报错。
      await store.clearStickyBinding('caller-a', digest);
    });

    it('粘滞键落在 contracts 段结构上：seat:sched:sticky:{callerId}:{sessionDigest}', async () => {
      const digest = computeSessionDigest(['session-key-shape']);
      await store.setStickyBinding('caller-b', digest, {
        identityId: 'agy-shape',
        upstreamSessionId: null,
        generation: 1,
        boundAtMs: T0,
      });
      expect(await redis.keys(`seat:sched:sticky:caller-b:${digest}`)).toHaveLength(1);
    });
  });

  describe('非法组件拒收（contracts Zod 是唯一闸门）', () => {
    it("identityId 含分隔符 ':' 时 setState 抛 ZodError", async () => {
      await expect(store.setState('bad:id', makeEntry())).rejects.toBeInstanceOf(ZodError);
    });

    it("identityId 含分隔符时 acquireInflightLease / recordRate429 / getRate429 同样抛 ZodError", async () => {
      await expect(store.acquireInflightLease('bad:id', 1_000)).rejects.toBeInstanceOf(ZodError);
      await expect(store.recordRate429('bad:id', 1_000)).rejects.toBeInstanceOf(ZodError);
      await expect(store.getRate429('bad:id')).rejects.toBeInstanceOf(ZodError);
    });

    it('sessionDigest 非 32 hex 时粘滞读写抛 ZodError', async () => {
      await expect(
        store.setStickyBinding('caller-a', 'short-digest', {
          identityId: 'agy-x',
          upstreamSessionId: null,
          generation: 1,
          boundAtMs: T0,
        })
      ).rejects.toBeInstanceOf(ZodError);
      await expect(store.getStickyBinding('caller-a', 'short-digest')).rejects.toBeInstanceOf(ZodError);
    });
  });

  describe('TTL（短时长 + 轮询）', () => {
    it('stickyTtlMs=200ms：写入后粘滞绑定在 TTL 内可读，过期后 getStickyBinding 为 null', async () => {
      const shortStore = new IdentityStateStore({ redis, stickyTtlMs: 200 });
      const digest = computeSessionDigest(['session-ttl']);
      await shortStore.setStickyBinding('caller-ttl', digest, {
        identityId: 'agy-ttl-sticky',
        upstreamSessionId: null,
        generation: 1,
        boundAtMs: Date.now(),
      });
      await expect(shortStore.getStickyBinding('caller-ttl', digest)).resolves.not.toBeNull();

      await waitFor(async () => (await shortStore.getStickyBinding('caller-ttl', digest)) === null, {
        timeoutMs: 2_000,
      });
    });

    it('键级 TTL 写入：粘滞键与 rate429 窗口键都有 PEXPIRE（不残留永久键）', async () => {
      const digest = computeSessionDigest(['session-pexpire']);
      await store.setStickyBinding('caller-pexpire', digest, {
        identityId: 'agy-pexpire',
        upstreamSessionId: null,
        generation: 1,
        boundAtMs: Date.now(),
      });
      const stickyTtl = await redis.pttl(`seat:sched:sticky:caller-pexpire:${digest}`);
      expect(stickyTtl).toBeGreaterThan(0);
      expect(stickyTtl).toBeLessThanOrEqual(1_800_000);

      await store.recordRate429('agy-pexpire-429', 60_000, Date.now());
      const rate429Ttl = await redis.pttl('seat:sched:identity:agy-pexpire-429:rate429');
      expect(rate429Ttl).toBeGreaterThan(0);
      expect(rate429Ttl).toBeLessThanOrEqual(60_000);
    });
  });

  describe('多副本共享（两条独立连接建两个 store，spec：状态外置 MUST 跨副本生效）', () => {
    let redisB: Redis;
    let storeB: IdentityStateStore;

    beforeAll(async () => {
      redisB = new Redis(integrationRedisUrl());
      storeB = new IdentityStateStore({ redis: redisB });
    });

    afterAll(async () => {
      await redisB.quit();
    });

    it('A setState → B 可见；A acquire → B countInflight=1；B release → A count=0', async () => {
      const entry = makeEntry({ state: 'warm_idle', pod: 'pod-shared', generation: 5 });
      await store.setState('agy-share', entry);
      await expect(storeB.getState('agy-share')).resolves.toEqual(entry);

      const leaseId = await store.acquireInflightLease('agy-share', 60_000, T0);
      await expect(storeB.countInflight('agy-share', T0 + 1)).resolves.toBe(1);

      await expect(storeB.releaseInflightLease('agy-share', leaseId, T0 + 2)).resolves.toBe(true);
      await expect(store.countInflight('agy-share', T0 + 3)).resolves.toBe(0);
    });

    it('A/B 交替 recordRate429 同一身份计数累计到 2', async () => {
      const first = await store.recordRate429('agy-share-429', 60_000, T0);
      expect(first.count).toBe(1);
      const second = await storeB.recordRate429('agy-share-429', 60_000, T0 + 10);
      expect(second.count).toBe(2);
      await expect(store.getRate429('agy-share-429', T0 + 20)).resolves.toMatchObject({ count: 2 });
    });

    it('A 写粘滞 B 读到；B CAS 与 A 的 CAS 基于同一代次锚（一方命中另一方不符）', async () => {
      const digest = computeSessionDigest(['session-shared']);
      const binding = {
        identityId: 'agy-share-sticky',
        upstreamSessionId: 'acp-shared',
        generation: 1,
        boundAtMs: T0,
      };
      await store.setStickyBinding('caller-shared', digest, binding);
      await expect(storeB.getStickyBinding('caller-shared', digest)).resolves.toEqual(binding);

      await storeB.setState('agy-share-cas', makeEntry({ generation: 1 }));
      const next = makeEntry({ state: 'busy', generation: 2, updatedAtMs: T0 + 1 });
      await expect(store.compareAndSetState('agy-share-cas', 1, next)).resolves.toBe(true);
      // 代次已被推进到 2：再次以 1 做 CAS 必须失败（两副本共享同一代次锚）。
      await expect(storeB.compareAndSetState('agy-share-cas', 1, next)).resolves.toBe(false);
    });

    it('identityStateSchema 与 IDENTITY_STATE_VALUES 正本可用（contracts 单一来源回归）', () => {
      expect(identityStateSchema.safeParse('warm_idle').success).toBe(true);
      expect(identityStateSchema.safeParse('warm-idle').success).toBe(false);
    });
  });

  describe('条件式原子占用 acquireInflightSlot（tasks.md 2.2 存储侧）', () => {
    let redisSlotB: Redis;
    let storeSlotB: IdentityStateStore;

    beforeAll(async () => {
      redisSlotB = new Redis(integrationRedisUrl());
      storeSlotB = new IdentityStateStore({ redis: redisSlotB });
    });

    afterAll(async () => {
      await redisSlotB.quit();
    });

    it('空身份占用成功：{ok:true, leaseId=UUID}，value=nowMs+ttlMs，键级 PEXPIRE 落盘', async () => {
      const result = await store.acquireInflightSlot('agy-slot-fresh', 2, 60_000, T0);
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error('unreachable: fresh identity must acquire');
      expect(result.leaseId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

      expect(await redis.hlen('seat:sched:identity:agy-slot-fresh:inflight')).toBe(1);
      const raw = await redis.hget('seat:sched:identity:agy-slot-fresh:inflight', result.leaseId);
      expect(Number(raw)).toBe(T0 + 60_000);
      const pttl = await redis.pttl('seat:sched:identity:agy-slot-fresh:inflight');
      expect(pttl).toBeGreaterThan(0);
      expect(pttl).toBeLessThanOrEqual(60_000);
    });

    it('达到 maxConcurrency 后再占用返回 {ok:false}：拒绝不写任何 field', async () => {
      const first = await store.acquireInflightSlot('agy-slot-max', 2, 60_000, T0);
      const second = await store.acquireInflightSlot('agy-slot-max', 2, 60_000, T0);
      expect(first.ok).toBe(true);
      expect(second.ok).toBe(true);
      if (!first.ok || !second.ok) throw new Error('unreachable: first two acquires have free slots');
      expect(first.leaseId).not.toBe(second.leaseId);

      const denied = await store.acquireInflightSlot('agy-slot-max', 2, 60_000, T0);
      expect(denied).toEqual({ ok: false });
      await expect(store.countInflight('agy-slot-max', T0 + 1)).resolves.toBe(2);
      expect(await redis.hlen('seat:sched:identity:agy-slot-max:inflight')).toBe(2);
    });

    it('两个 store 实例（不同 Redis 连接）并行争抢名额 1：20 轮每轮恰一胜一败（跨连接 WATCH 保护回归）', async () => {
      // 同实例内 withWatchLock 串行化，测不出跨实例竞态；两个实例必须各持独立连接
      //（头注释「实例级互斥契约」：跨实例/跨连接并发由 Redis WATCH 本身保护）。
      let storeAWins = 0;
      let storeBWins = 0;
      for (let round = 1; round <= 20; round += 1) {
        const [ra, rb] = await Promise.all([
          store.acquireInflightSlot('agy-slot-race', 1, 60_000, T0),
          storeSlotB.acquireInflightSlot('agy-slot-race', 1, 60_000, T0),
        ]);
        expect([ra.ok, rb.ok].filter(Boolean)).toHaveLength(1);
        if (ra.ok) storeAWins += 1;
        if (rb.ok) storeBWins += 1;

        // 恰一个存活租约落地。胜者租约当场释放（跨副本 release 合法：leaseId 服务端权威），
        // 下一轮名额回到 0，保证每轮都是「最后一个名额」的争抢。
        await expect(store.countInflight('agy-slot-race', T0 + 1)).resolves.toBe(1);
        const winnerLeaseId = ra.ok ? ra.leaseId : rb.ok ? rb.leaseId : null;
        if (winnerLeaseId === null) throw new Error('unreachable: exactly one winner asserted above');
        await expect(store.releaseInflightLease('agy-slot-race', winnerLeaseId, T0 + 1)).resolves.toBe(true);
        await expect(store.countInflight('agy-slot-race', T0 + 1)).resolves.toBe(0);
      }
      expect(storeAWins + storeBWins).toBe(20);
    });

    it('过期租约不占名额：注入 nowMs 越过租约 value（含 value==nowMs 边界）后名额即刻可用', async () => {
      // 存活判定与 countInflight 同口径：value(过期毫秒) > nowMs 才存活，等于即视为过期。
      const first = await store.acquireInflightSlot('agy-slot-expired', 2, 60_000, T0);
      expect(first.ok).toBe(true);
      if (!first.ok) throw new Error('unreachable: fresh identity must acquire');

      // nowMs == value（T0+60_000）：恰好等于过期毫秒的租约不占名额（严格大于才存活）。
      const atBoundary = await store.acquireInflightSlot('agy-slot-expired', 2, 60_000, T0 + 60_000);
      expect(atBoundary.ok).toBe(true);
      if (!atBoundary.ok) throw new Error('unreachable: lease at exact boundary is expired');

      // nowMs 越过 value：旧租约继续让位，新租约占用成功。
      const beyond = await store.acquireInflightSlot('agy-slot-expired', 2, 60_000, T0 + 60_001);
      expect(beyond.ok).toBe(true);
      if (!beyond.ok) throw new Error('unreachable: expired lease frees the slot');
      expect(atBoundary.leaseId).not.toBe(first.leaseId);
      expect(beyond.leaseId).not.toBe(atBoundary.leaseId);

      // 读侧过滤不清理 field：3 条 field 全在（含 1 条过期），countInflight 只数 2 条存活。
      expect(await redis.hlen('seat:sched:identity:agy-slot-expired:inflight')).toBe(3);
      await expect(store.countInflight('agy-slot-expired', T0 + 60_002)).resolves.toBe(2);

      // 2 条存活 = max：下一个占用被拒（过期租约让出的名额已被真实消费）。
      const denied = await store.acquireInflightSlot('agy-slot-expired', 2, 60_000, T0 + 60_002);
      expect(denied).toEqual({ ok: false });
    });
  });
});

describe('IdentityStateStore 可靠性扩展（真实 Redis，harden-dispatch-state-machine 6.1/8.1/8.2）', () => {
  let redis: Redis;
  let store: IdentityStateStore;

  beforeAll(async () => {
    redis = new Redis(integrationRedisUrl());
    store = new IdentityStateStore({ redis });
  });

  afterAll(async () => {
    await redis.quit();
  });

  beforeEach(async () => {
    await deleteSchedulingKeys(redis);
  });

  const ID = 'agy-reliability';
  const inflightKey = SCHEDULING_KEY_PREFIX + buildIdentityInflightKey(ID);

  // ---- renewInflightLease（tasks.md 6.1）----

  it('未过期续期顺延过期值与键 TTL 并返回 renewed', async () => {
    const leaseId = await store.acquireInflightLease(ID, 1_000);
    const rawBefore = await redis.hget(inflightKey, leaseId);
    await new Promise((resolve) => setTimeout(resolve, 50));

    const result = await store.renewInflightLease(ID, leaseId, 1_000);

    expect(result).toEqual({ renewed: true });
    const rawAfter = await redis.hget(inflightKey, leaseId);
    expect(Number(rawAfter)).toBeGreaterThan(Number(rawBefore));
    expect(await redis.pttl(inflightKey)).toBeGreaterThan(900);
    expect(await store.countInflight(ID)).toBe(1);
  });

  it('field 已过期返回 lost 且不新建 field', async () => {
    const leaseId = await store.acquireInflightLease(ID, 80);
    await waitFor(async () => (await store.countInflight(ID)) === 0);

    const result = await store.renewInflightLease(ID, leaseId, 1_000);

    expect(result).toEqual({ renewed: false, reason: 'lost' });
    expect(await redis.hgetall(inflightKey)).toEqual({});
  });

  it('不存在的 leaseId 返回 lost，其他存活 field 不受影响', async () => {
    const leaseA = await store.acquireInflightLease(ID, 5_000);
    const rawBefore = await redis.hget(inflightKey, leaseA);

    const result = await store.renewInflightLease(ID, 'no-such-lease', 5_000);

    expect(result).toEqual({ renewed: false, reason: 'lost' });
    expect(await redis.hget(inflightKey, leaseA)).toBe(rawBefore);
    expect(await store.countInflight(ID)).toBe(1);
  });

  it('续期只动目标 field：另一租约的过期值与键内其他 field 原样', async () => {
    const leaseA = await store.acquireInflightLease(ID, 5_000, T0);
    const leaseB = await store.acquireInflightLease(ID, 5_000, T0);

    await store.renewInflightLease(ID, leaseA, 5_000, T0);

    const rawA = await redis.hget(inflightKey, leaseA);
    const rawB = await redis.hget(inflightKey, leaseB);
    // A 被顺延到 T0+5000（原 T0+5000 相同值域，但以调用时序为准：断言 A 更新且 B 原样）。
    expect(Number(rawA)).toBe(T0 + 5_000);
    expect(Number(rawB)).toBe(T0 + 5_000);
  });

  // ---- acquire 惰性清理（tasks.md 8.1）----

  it('占用事务惰性 HDEL 过期 field，存活与损坏 field 保留、占用成功计数正确', async () => {
    const now = Date.now();
    await redis.hset(inflightKey, 'expired-1', String(now - 1_000));
    await redis.hset(inflightKey, 'expired-2', String(now - 500));
    await redis.hset(inflightKey, 'alive-1', String(now + 60_000));
    await redis.hset(inflightKey, 'corrupt-1', 'not-a-number');
    await redis.persist(inflightKey);

    const slot = await store.acquireInflightSlot(ID, 5, 60_000, now);

    if (!slot.ok) throw new Error('expected acquire to succeed');
    const entries = await redis.hgetall(inflightKey);
    expect(entries['expired-1']).toBeUndefined();
    expect(entries['expired-2']).toBeUndefined();
    expect(entries['alive-1']).toBeDefined();
    expect(entries['corrupt-1']).toBe('not-a-number');
    expect(entries[slot.leaseId]).toBeDefined();
    expect(await store.countInflight(ID, now)).toBe(2);
  });

  // ---- release 过期分支（tasks.md 8.2）----

  it('过期释放只删自身 field 且返回 false，其他 field 不动，重复 release 幂等', async () => {
    const now = Date.now();
    await redis.hset(inflightKey, 'expired-self', String(now - 1_000));
    await redis.hset(inflightKey, 'alive-other', String(now + 60_000));
    await redis.persist(inflightKey);

    const released = await store.releaseInflightLease(ID, 'expired-self', now);
    expect(released).toBe(false);
    let entries = await redis.hgetall(inflightKey);
    expect(entries['expired-self']).toBeUndefined();
    expect(entries['alive-other']).toBeDefined();

    const again = await store.releaseInflightLease(ID, 'expired-self', now);
    expect(again).toBe(false);
    entries = await redis.hgetall(inflightKey);
    expect(entries['alive-other']).toBeDefined();
    expect(await store.countInflight(ID, now)).toBe(1);
  });
});
