import { randomUUID } from 'node:crypto';

import {
  buildIdentityInflightKey,
  buildIdentityRateLimitKey,
  buildIdentityStateKey,
  buildStickyKey,
  identityStateSchema,
  type IdentityState,
} from '@jupiter/contracts';
import type { Redis } from 'ioredis';

import type { DispatchReliabilityMetrics } from './reliability-metrics.js';

/**
 * 调度身份状态存储（tasks.md 1.2：Redis 七态 / 并发租约 / 429 计数 / 粘滞绑定）。
 *
 * 键来源（单一来源红线）：
 * - 键组件构造一律用 shared/contracts 的正本函数（buildStickyKey / buildIdentityStateKey /
 *   buildIdentityInflightKey / buildIdentityRateLimitKey），本模块不复刻任何键格式或校验；
 *   非法组件（如含分隔符 `:` 的 identityId、非 32 hex 的 sessionDigest）由 contracts 内的
 *   Zod schema 直接抛 ZodError。
 * - contracts 只冻结键段格式（session-keys.ts D5：部署配置不进契约包）；部署层前缀在本模块
 *   以 `SCHEDULING_KEY_PREFIX = 'seat:sched:'` 整体外拼在 contracts 键之外。
 *
 * 客户端可控输入红线：
 * - 本模块全部键组件来自 PG 登记数据（identityId、callerId）或服务端生成（leaseId=randomUUID、
 *   digest 由调用方经 contracts computeSessionDigest 产出）；租约 field 绝不接受调用方传入，
 *   与 admission 并发租约同理由：客户端可控 ID 可被重放，可破坏租约/计数的不可预测性。
 * - contracts 的 Zod schema 校验是第二道闸，不是唯一闸门。
 *
 * 并发租约形态（与 admission 一致，见 src/admission/concurrency-limiter.ts + scripts/concurrency.lua）：
 * - HASH，field=服务端 randomUUID()，value=过期毫秒时间，键级 PEXPIRE=租约 TTL。
 * - release 先 HGET 原子校验 field 存在且未过期才 HDEL（WATCH/MULTI 保证）；过期或不存在
 *   返回 false 且绝不影响其他 field——「旧 Pod 过期租约释放不了新占用」的存储层保证；
 *   release 遇到自身已过期的 field 时只 HDEL 该 field（惰性回收，仍返回 false）。
 * - countInflight 只数 value > nowMs 的 field（读侧过滤）。
 * - 惰性回收（harden-dispatch-state-machine D5）：acquire 的占用事务顺带 HDEL 本次扫描
 *   发现的过期 field，release 回收自身过期 field；损坏 field 一律保留；键级 PEXPIRE
 *   继续作为整键无活跃 field 时的最终回收。
 * - 同一身份的租约 TTL 应保持统一：键级 PEXPIRE 取最新一次 acquire/renew 的 TTL，若混用
 *   悬殊的 TTL，短 TTL acquire 会缩短整个键的存活（admission 场景全租约同 TTL，无此问题）。
 *
 * 原子性纪律（本模块不新增任何 Lua 脚本）：
 * - 多步读改写（CAS、release 校验删除、429 窗口重置、冷却 TTL 伸缩）一律 WATCH/MULTI
 *   乐观锁：WATCH 键 → 读 → 校验 → MULTI 写 → EXEC；EXEC 返回 null（WATCH 被并发写入打断）
 *   按冲突重试，最多 CAS_MAX_RETRIES 次重试仍冲突则抛错（不静默吞冲突）。
 * - 无读依赖的盲写（acquire 的 HSET+PEXPIRE）用 MULTI 打包即可，自身无需 WATCH；但其
 *   EXEC 同样会清掉同连接上的全部 WATCH，故仍须进实例互斥锁（见下「实例级互斥契约」）。
 *
 * 实例级互斥契约（评审修复：共享连接上的 WATCH/MULTI 失护）：
 * - Redis 中任何 EXEC（无论属于哪个事务）都会取消同一连接上的全部 WATCH，而 ioredis 在
 *   exec() 时才把 MULTI…EXEC 批量发出；因此同一注入连接上重叠的事务会相互破坏对方的
 *   WATCH 保护——带 WATCH 的段被任何未入锁的 EXEC 插队后即失去冲突检测，等价于无保护
 *   执行（评审实证：同连接并发 CAS 同代次双 true、静默丢更新；acquire 的盲写事务 EXEC
 *   同样能剥掉在飞 watch 段的 WATCH，首轮修复曾漏掉它）。跨连接并发不受影响——这正是
 *   单连接集成测试测不出的盲区。
 * - 本 store 实例内置进程级 async mutex（自实现 promise 链，不新增依赖），串行化实例内
 *   所有 MULTI/EXEC：CAS / release / recordRate429 / setRate429Cooldown 的 watch→exec 段，
 *   以及 acquire 的盲写事务（它的 EXEC 会剥掉同连接在飞段的 WATCH，必须同锁串行）。
 *   不产生 EXEC 的单命令读写（getState/setState、countInflight、getRate429、粘滞 SET/DEL）
 *   不进锁——单命令本身原子，且不会剥掉任何 WATCH；它们若与 watch 段改到同一个键，只会
 *   触发该段 EXEC 合法的中止重试，不构成丢更新通道。
 * - 装配约定：一个 store 实例独占一个注入连接（每进程一连接是组 1.3 的正常消费模式）；
 *   跨实例 / 跨连接并发由 Redis WATCH 本身保护。不要让两个 store 实例共享同一连接。
 *
 * rate429 存储形态（简报允许自行选择，此处选 HASH 多字段而非 JSON）：
 * - `count`（窗口内计数）、`window_start_ms`（窗口起点）、`window_ms`（窗口宽度）、
 *   可选 `cooldown_until_ms`（冷却截止）。选 HASH 的理由：setRate429Cooldown 只写单个 field，
 *   不必读改写整个 JSON；HGETALL 直接可读，运维排查免 JSON 解析。
 * - recordRate429：now - window_start_ms >= window_ms 即重置 count=1 并更新窗口起点；
 *   否则 count+1。窗口键 TTL 恒不小于「窗口终点」（PEXPIRE max(windowMs, 现存 PTTL)）。
 * - setRate429Cooldown：写 cooldown_until_ms 并把键 TTL 伸到冷却截止；两处 PEXPIRE 都取
 *   max(现存活时间, 目标)（只伸不缩）——若允许缩短，冷却与窗口同键会互相抹掉对方的数据。
 * - 冷却截止已过（<= nowMs）时 setRate429Cooldown 为 no-op：写一个过去的时间戳只会造出
 *   无活跃语义的字段，还会给无 TTL 的键续命。getRate429 只做展示层修正（过期窗口 count
 *   归零、无窗口返回空快照），绝不回写存储。
 *
 * 脏数据策略：所有 JSON 值与 HASH 数值字段读取都包 try/catch / Number 校验，坏值 warn
 * （deps.logger.warn）+ 当 null/空处理，不让一条脏数据炸掉读路径；state 值写入前用
 * contracts identityStateSchema.parse 校验，读出后仍做 shape 校验（防御性双闸）。
 *
 * 连接纪律：ioredis 客户端由调用方注入（deps.redis），本模块不建连接、不关闭连接。
 */

/** 部署层键前缀：整体拼接在 contracts 键之外（session-keys.ts D5 允许）。 */
export const SCHEDULING_KEY_PREFIX = 'seat:sched:';

/** 粘滞绑定默认 TTL：30 分钟（design §6.2 会话粘滞）；构造可注入覆盖。 */
export const DEFAULT_STICKY_TTL_MS = 1_800_000;

/** WATCH/MULTI 乐观锁冲突重试上限（重试次数；总尝试 = 1 + 该值）。仍冲突抛错，不静默。 */
const CAS_MAX_RETRIES = 3;

/** 结构化事件日志最小面（pino Logger 满足该结构；测试注入捕获桩）。 */
export interface StoreEventLogger {
  warn(obj: object, msg: string): void;
}

/** 身份当前状态条目：七态取值、所在 Pod、代次与更新时刻。 */
export interface IdentityStateEntry {
  state: IdentityState;
  pod: string | null;
  generation: number;
  updatedAtMs: number;
}

/** 会话粘滞绑定：身份与 ACP 会话号的对应关系。 */
export interface StickyBinding {
  identityId: string;
  upstreamSessionId: string | null;
  generation: number;
  boundAtMs: number;
}

/** 429 计数快照：窗口内计数、窗口起点与冷却截止（无活跃冷却为 null）。 */
export interface Rate429Snapshot {
  count: number;
  windowStartMs: number;
  cooldownUntilMs: number | null;
}

/** state 值的读侧 shape 校验（写侧已由 identityStateSchema.parse 把关，读侧防御脏数据）。 */
function isStateEntry(value: unknown): value is IdentityStateEntry {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    identityStateSchema.safeParse(v.state).success &&
    typeof v.generation === 'number' &&
    Number.isFinite(v.generation) &&
    typeof v.updatedAtMs === 'number' &&
    Number.isFinite(v.updatedAtMs) &&
    (typeof v.pod === 'string' || v.pod === null)
  );
}

/** 粘滞值的读侧 shape 校验。 */
function isStickyBinding(value: unknown): value is StickyBinding {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.identityId === 'string' &&
    typeof v.generation === 'number' &&
    Number.isFinite(v.generation) &&
    typeof v.boundAtMs === 'number' &&
    Number.isFinite(v.boundAtMs) &&
    (typeof v.upstreamSessionId === 'string' || v.upstreamSessionId === null)
  );
}

/** HASH 数值字段安全解析：缺失为 null；非数值视为损坏返回 null（由调用方 warn）。 */
function hashNumberOrNull(raw: string | null | undefined): number | null {
  if (raw === null || raw === undefined) return null;
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

/**
 * 过期租约 field 筛选纯函数（harden-dispatch-state-machine D5 / tasks.md 8.3）：
 * value 为有限数字且 <= nowMs 的 field 判过期（等于 now 即到期，与全仓到期比较口径一致）；
 * 非有限数字（损坏值）不删，保留给调用方 warn。只筛列表，不做任何 IO。
 */
export function collectExpiredFields(entries: Record<string, string>, nowMs: number): string[] {
  const expired: string[] = [];
  for (const [field, rawExpireAt] of Object.entries(entries)) {
    const expireAt = hashNumberOrNull(rawExpireAt);
    if (expireAt === null) continue;
    if (expireAt <= nowMs) expired.push(field);
  }
  return expired;
}

/**
 * 调度身份状态存储。键组件校验由 contracts 完成（Zod 抛 ZodError），本模块只负责
 * 前缀拼接、JSON 编解码、WATCH/MULTI 原子语义与 TTL 纪律。
 */
export class IdentityStateStore {
  private readonly redis: Redis;
  private readonly stickyTtlMs: number;
  private readonly logger?: StoreEventLogger;
  private readonly metrics?: DispatchReliabilityMetrics;

  /** 实例级 watch 互斥锁的队尾 promise（见头注释「实例级互斥契约」）。 */
  private watchLockTail: Promise<unknown> = Promise.resolve();

  constructor(deps: {
    /** 调用方注入的 ioredis 客户端；本模块不建连接、不关闭连接。 */
    redis: Redis;
    /** 粘滞绑定 TTL（毫秒），默认 30 分钟；测试注入短时长验证过期。 */
    stickyTtlMs?: number;
    /** 结构化事件日志（脱敏管道由调用方负责）；缺省时脏数据路径静默降级。 */
    logger?: StoreEventLogger;
    /** 可靠性指标（harden-dispatch-state-machine D5/D7）：惰性清理计数；缺省不计数。 */
    metrics?: DispatchReliabilityMetrics;
  }) {
    this.redis = deps.redis;
    this.stickyTtlMs = deps.stickyTtlMs ?? DEFAULT_STICKY_TTL_MS;
    this.logger = deps.logger;
    this.metrics = deps.metrics;
  }

  /**
   * 在实例级互斥锁下执行 fn：同一 store 实例上的 watch→exec 段严格串行。
   * 自实现 promise 链（不新增依赖）：调用接在队尾之后，fn 结果原样返回给本次调用者；
   * fn 抛错只传播给调用者，不传染锁链（队尾恒为 settled，后续排队者照常执行）。
   * 锁内不得再进锁（四个 watch 段互不嵌套，无死锁路径）。
   */
  private withWatchLock<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.watchLockTail.then(fn);
    this.watchLockTail = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  }

  // ---- 键构造（contracts 正本 + 部署层前缀；非法组件在此抛 ZodError） ----

  private stateKey(identityId: string): string {
    return SCHEDULING_KEY_PREFIX + buildIdentityStateKey(identityId);
  }

  private inflightKey(identityId: string): string {
    return SCHEDULING_KEY_PREFIX + buildIdentityInflightKey(identityId);
  }

  private rate429Key(identityId: string): string {
    return SCHEDULING_KEY_PREFIX + buildIdentityRateLimitKey(identityId);
  }

  private stickyKey(callerId: string, sessionDigest: string): string {
    return SCHEDULING_KEY_PREFIX + buildStickyKey(callerId, sessionDigest);
  }

  // ---- JSON 读取与脏数据兜底 ----

  /** JSON.parse 外包 try/catch：坏值 warn 后按 null 处理，不让一条脏数据炸掉读路径。 */
  private parseJson(raw: string | null, key: string, kind: string): unknown {
    if (raw === null) return null;
    try {
      return JSON.parse(raw) as unknown;
    } catch (error) {
      this.logger?.warn({ err: error, key, kind }, `unreadable ${kind} value treated as empty`);
      return null;
    }
  }

  // ---- 七态状态（JSON 整体覆盖写；generation 由调用方管理） ----

  /** 读取身份当前状态；不存在或脏数据返回 null。 */
  async getState(identityId: string): Promise<IdentityStateEntry | null> {
    const key = this.stateKey(identityId);
    const parsed = this.parseJson(await this.redis.get(key), key, 'identity state');
    if (parsed === null) return null;
    if (!isStateEntry(parsed)) {
      this.logger?.warn({ key, kind: 'identity state' }, 'identity state value failed shape check; treated as empty');
      return null;
    }
    return parsed;
  }

  /** 整体覆盖写：state 值先过 contracts identityStateSchema（非法取值抛 ZodError）。 */
  async setState(identityId: string, entry: IdentityStateEntry): Promise<void> {
    const key = this.stateKey(identityId);
    identityStateSchema.parse(entry.state);
    await this.redis.set(key, JSON.stringify(entry));
  }

  /**
   * WATCH/MULTI 原子 CAS：当前 generation 与 expectGeneration 一致才覆盖写。
   * 键不存在视为代次 0（expectGeneration=0 的初始写入路径）；代次不符 unwatch 返回 false；
   * EXEC 返回 null（WATCH 被并发写入打断）按冲突重试，超过上限抛错。
   * watch→exec 段经实例级互斥锁串行（同连接重叠调用的 WATCH 失护，见头注释）。
   */
  async compareAndSetState(
    identityId: string,
    expectGeneration: number,
    next: IdentityStateEntry
  ): Promise<boolean> {
    const key = this.stateKey(identityId);
    identityStateSchema.parse(next.state);
    return this.withWatchLock(async () => {
      for (let attempt = 0; attempt <= CAS_MAX_RETRIES; attempt += 1) {
        await this.redis.watch(key);
        const currentGeneration = this.readGeneration(await this.redis.get(key), key);
        if (currentGeneration !== expectGeneration) {
          await this.redis.unwatch();
          return false;
        }
        const execResult = await this.redis.multi().set(key, JSON.stringify(next)).exec();
        if (execResult === null) continue; // WATCH 被打断：并发写入冲突，重试。
        const execError = execResult[0]?.[0];
        if (execError) throw new Error(`identity state CAS write failed: ${key}`, { cause: execError });
        return true;
      }
      throw new Error(`identity state CAS conflict after ${CAS_MAX_RETRIES + 1} attempts: ${key}`);
    });
  }

  /** 读当前代次：键不存在或脏数据按 0 处理（0 = 可被 expectGeneration=0 的 CAS 覆写重建）。 */
  private readGeneration(raw: string | null, key: string): number {
    const parsed = this.parseJson(raw, key, 'identity state');
    if (typeof parsed === 'object' && parsed !== null) {
      const generation = (parsed as Record<string, unknown>).generation;
      if (typeof generation === 'number' && Number.isFinite(generation)) return generation;
    }
    return 0;
  }

  // ---- 并发租约（HASH，field=服务端 randomUUID，value=过期毫秒；admission 同形态） ----

  /**
   * 占用一个并发租约，返回服务端生成的 leaseId（UUID，绝不由调用方指定）。
   * HSET 与键级 PEXPIRE 用 MULTI 打包原子落库（无读依赖，自身无需 WATCH）。
   * 事务仍经实例级互斥锁串行：EXEC 无差别取消同连接全部 WATCH，本事务不入锁就会剥掉
   * 同实例在飞 watch 段（如 CAS）的 WATCH，留下丢更新通道（见头注释「实例级互斥契约」）。
   */
  async acquireInflightLease(identityId: string, ttlMs: number, nowMs: number = Date.now()): Promise<string> {
    const key = this.inflightKey(identityId);
    const leaseId = randomUUID();
    return this.withWatchLock(async () => {
      const execResult = await this.redis
        .multi()
        .hset(key, leaseId, String(nowMs + ttlMs))
        .pexpire(key, ttlMs)
        .exec();
      if (execResult?.some(([error]) => error !== null)) {
        throw new Error(`inflight lease write failed: ${key}`);
      }
      return leaseId;
    });
  }

  /**
   * 条件式原子占用（tasks.md 2.2 存储侧）：存活租约数 < maxConcurrency 才占用并返回
   * `{ ok: true, leaseId }`；已达上限返回 `{ ok: false }` 且不写任何 field。
   * 与 acquireInflightLease（无读依赖的盲写）不同，本方法带读依赖（数存活租约决定是否
   * 占用），读改写必须 WATCH/MULTI 乐观锁：WATCH inflight 键 → HGETALL 数 value(过期毫秒)
   * > nowMs 的存活租约 → ≥ maxConcurrency 时 unwatch 返回 {ok:false} → 未达限才 MULTI
   * HSET+PEXPIRE EXEC。名额判定与写入落在同一 watch 段内：并发占用者对键的任何写入都会
   * 打断在飞段的 WATCH（EXEC null 按冲突重试，≤ CAS_MAX_RETRIES 次仍冲突抛错，不静默），
   * 故「读到未满」与「写入占用」之间不存在可插队的 TOCTOU 窗口，两个副本争抢最后一个
   * 名额时恰一个成功。不新增 Lua（头注释原子性纪律）。
   * field 恒为服务端 randomUUID()，绝不接受调用方传入（头注释客户端可控输入红线）；
   * value=过期毫秒（nowMs+ttlMs），键级 PEXPIRE=ttlMs（与 acquireInflightLease 同形态，
   * 同一身份的租约 TTL 应保持统一，见头注释「并发租约形态」）。
   * watch→exec 段经实例级互斥锁串行（同连接重叠调用的 WATCH 失护，见头注释）。
   * 存活判定与 countInflight 同口径：value > nowMs；损坏 field warn 后不占名额。
   * 惰性清理（harden-dispatch-state-machine D5 / tasks.md 8.1）：占用事务对本次扫描发现
   * 的过期 field（collectExpiredFields：有限数字且 <= nowMs）在同一 MULTI 内排队 HDEL，
   * 实际删除数累加 jupiter_dispatch_lease_cleanup_total{trigger='acquire'}；损坏 field
   * 不删（维持 warn 与不计数），存活 field 与其他租约不受影响。
   */
  async acquireInflightSlot(
    identityId: string,
    maxConcurrency: number,
    ttlMs: number,
    nowMs: number = Date.now()
  ): Promise<{ ok: true; leaseId: string } | { ok: false }> {
    const key = this.inflightKey(identityId);
    return this.withWatchLock(async () => {
      for (let attempt = 0; attempt <= CAS_MAX_RETRIES; attempt += 1) {
        await this.redis.watch(key);
        const entries = await this.redis.hgetall(key);
        const expiredFields = collectExpiredFields(entries, nowMs);
        let aliveCount = 0;
        for (const [field, rawExpireAt] of Object.entries(entries)) {
          const expireAt = hashNumberOrNull(rawExpireAt);
          if (expireAt === null) {
            this.logger?.warn(
              { key, field },
              'identity inflight lease value unreadable; field not counted'
            );
            continue;
          }
          if (expireAt > nowMs) aliveCount += 1;
        }
        if (aliveCount >= maxConcurrency) {
          await this.redis.unwatch();
          return { ok: false };
        }
        const leaseId = randomUUID();
        const write = this.redis
          .multi()
          .hset(key, leaseId, String(nowMs + ttlMs))
          .pexpire(key, ttlMs);
        for (const field of expiredFields) {
          write.hdel(key, field);
        }
        const execResult = await write.exec();
        if (execResult === null) continue; // WATCH 被打断：键被并发修改，重试（重读计数）。
        const execError = execResult.find(([error]) => error !== null)?.[0];
        if (execError) throw new Error(`inflight slot acquire write failed: ${key}`, { cause: execError });
        this.metrics?.incLeaseCleanup('acquire', expiredFields.length);
        return { ok: true, leaseId };
      }
      throw new Error(`inflight slot acquire conflict after ${CAS_MAX_RETRIES + 1} attempts: ${key}`);
    });
  }

  /**
   * 释放并发租约：true = 确有该存活租约且被本调用释放。
   * WATCH 键 → HGET 校验 field 存在且未过期 → 才 MULTI HDEL；不存在（nil）返回 false 且
   * 绝不影响其他 field（「旧 Pod 过期租约释放不了新占用」的存储层保证）。幂等：同一
   * leaseId 重复 release，第二次因 field 已不存在返回 false。
   * 过期分支（harden-dispatch-state-machine D5 / tasks.md 8.2）：本 leaseId 的 value 为
   * 有限数字且 <= nowMs 时，在 WATCH/MULTI 内只 HDEL 这一个自身 field（删除数累加
   * jupiter_dispatch_lease_cleanup_total{trigger='release'}）后仍返回 false——语义保持
   * 「未释放存活租约」，只是顺手回收了已无占用语义的 field；损坏 value 不删不动。
   * watch→exec 段经实例级互斥锁串行（同连接重叠调用的 WATCH 失护，见头注释）。
   */
  async releaseInflightLease(identityId: string, leaseId: string, nowMs: number = Date.now()): Promise<boolean> {
    const key = this.inflightKey(identityId);
    return this.withWatchLock(async () => {
      for (let attempt = 0; attempt <= CAS_MAX_RETRIES; attempt += 1) {
        await this.redis.watch(key);
        const rawExpireAt = await this.redis.hget(key, leaseId);
        const expireAt = hashNumberOrNull(rawExpireAt);
        if (expireAt === null) {
          // 不存在或损坏：不动任何 field（损坏值维持现状不删），靠键级 TTL 最终回收。
          await this.redis.unwatch();
          return false;
        }
        if (expireAt <= nowMs) {
          // 已过期：只回收本 leaseId 自己的 field，其他 field 一概不动；返回 false 不变。
          const execResult = await this.redis.multi().hdel(key, leaseId).exec();
          if (execResult === null) continue; // WATCH 被打断：键被并发修改，重试。
          const execError = execResult[0]?.[0];
          if (execError) throw new Error(`inflight lease release failed: ${key}`, { cause: execError });
          const deletedExpired = Number(execResult[0]?.[1] ?? 0);
          this.metrics?.incLeaseCleanup('release', deletedExpired);
          return false;
        }
        const execResult = await this.redis.multi().hdel(key, leaseId).exec();
        if (execResult === null) continue; // WATCH 被打断：键被并发修改，重试。
        const execError = execResult[0]?.[0];
        if (execError) throw new Error(`inflight lease release failed: ${key}`, { cause: execError });
        const deleted = Number(execResult[0]?.[1] ?? 0);
        return deleted === 1;
      }
      throw new Error(`inflight lease release conflict after ${CAS_MAX_RETRIES + 1} attempts: ${key}`);
    });
  }

  /**
   * 续期并发租约（harden-dispatch-state-machine D3 / tasks.md 6.1）：只在 field 存在且
   * value > nowMs（存活）时顺延过期时刻（HSET 新过期值）并对键 PEXPIRE（TTL 与 acquire
   * 一致）。field 不存在或已过期返回 `{ renewed: false, reason: 'lost' }`——绝不新建
   * field，不伪造续期成功（规格只承诺「Redis 可用且续期成功期间同一 leaseId 持续被
   * 计数」，Redis 数据丢失场景经 lost 结果与日志可观测）。
   * WATCH 冲突按既有 CAS_MAX_RETRIES 重试，仍冲突抛错。watch→exec 段经实例级互斥锁
   * 串行（同连接重叠调用的 WATCH 失护，见头注释）。
   */
  async renewInflightLease(
    identityId: string,
    leaseId: string,
    ttlMs: number,
    nowMs: number = Date.now()
  ): Promise<{ renewed: true } | { renewed: false; reason: 'lost' }> {
    const key = this.inflightKey(identityId);
    return this.withWatchLock(async () => {
      for (let attempt = 0; attempt <= CAS_MAX_RETRIES; attempt += 1) {
        await this.redis.watch(key);
        const rawExpireAt = await this.redis.hget(key, leaseId);
        const expireAt = hashNumberOrNull(rawExpireAt);
        if (expireAt === null || expireAt <= nowMs) {
          await this.redis.unwatch();
          return { renewed: false, reason: 'lost' as const };
        }
        const execResult = await this.redis
          .multi()
          .hset(key, leaseId, String(nowMs + ttlMs))
          .pexpire(key, ttlMs)
          .exec();
        if (execResult === null) continue; // WATCH 被打断：键被并发修改，重试。
        const execError = execResult.find(([error]) => error !== null)?.[0];
        if (execError) throw new Error(`inflight lease renew failed: ${key}`, { cause: execError });
        return { renewed: true };
      }
      throw new Error(`inflight lease renew conflict after ${CAS_MAX_RETRIES + 1} attempts: ${key}`);
    });
  }

  /** 存活租约计数：HGETALL 后只数 value(过期毫秒) > nowMs 的 field（读侧过滤，不清理）。 */
  async countInflight(identityId: string, nowMs: number = Date.now()): Promise<number> {
    const key = this.inflightKey(identityId);
    const entries = await this.redis.hgetall(key);
    let count = 0;
    for (const [field, rawExpireAt] of Object.entries(entries)) {
      const expireAt = hashNumberOrNull(rawExpireAt);
      if (expireAt === null) {
        this.logger?.warn(
          { key, field },
          'identity inflight lease value unreadable; field not counted'
        );
        continue;
      }
      if (expireAt > nowMs) count += 1;
    }
    return count;
  }

  // ---- 429 计数窗口与限速冷却（HASH：count / window_start_ms / window_ms / cooldown_until_ms） ----

  /**
   * 记录一次 429：窗口内（now - window_start_ms < window_ms）计数 +1；超窗重置 count=1
   * 并更新窗口起点。WATCH/MULTI 乐观锁，冲突重试后仍失败抛错。键 TTL 取
   * max(windowMs, 现存 PTTL)：既盖住窗口终点，又不缩短 setRate429Cooldown 伸出去的冷却 TTL。
   * watch→exec 段经实例级互斥锁串行（同连接重叠调用的 WATCH 失护，见头注释）。
   */
  async recordRate429(identityId: string, windowMs: number, nowMs: number = Date.now()): Promise<Rate429Snapshot> {
    const key = this.rate429Key(identityId);
    return this.withWatchLock(async () => {
      for (let attempt = 0; attempt <= CAS_MAX_RETRIES; attempt += 1) {
        await this.redis.watch(key);
        const rawCount = await this.redis.hget(key, 'count');
        const rawWindowStart = await this.redis.hget(key, 'window_start_ms');
        const rawWindowMs = await this.redis.hget(key, 'window_ms');
        const rawCooldown = await this.redis.hget(key, 'cooldown_until_ms');
        const pttl = await this.redis.pttl(key);

        const prevCount = hashNumberOrNull(rawCount);
        if (rawCount !== undefined && rawCount !== null && prevCount === null) {
          this.logger?.warn({ key, field: 'count' }, 'identity rate429 count value unreadable; reset to 0');
        }
        const windowStart = hashNumberOrNull(rawWindowStart);
        const storedWindowMs = hashNumberOrNull(rawWindowMs);

        // 窗口判定：无窗口、或 now 已超出 window_start + window_ms 即超窗（含窗口宽度缺失的
        // 防御分支——窗口宽度是本模块写入的，正常恒存在）。
        const windowMsSafe = storedWindowMs !== null && storedWindowMs > 0 ? storedWindowMs : windowMs;
        const inWindow =
          windowStart !== null && storedWindowMs !== null && nowMs - windowStart < windowMsSafe;

        const count = inWindow ? (prevCount ?? 0) + 1 : 1;
        const newWindowStart = inWindow && windowStart !== null ? windowStart : nowMs;
        const ttlMs = Math.max(windowMs, pttl > 0 ? pttl : 0);

        const execResult = await this.redis
          .multi()
          .hset(key, 'count', String(count))
          .hset(key, 'window_start_ms', String(newWindowStart))
          .hset(key, 'window_ms', String(windowMs))
          .pexpire(key, ttlMs)
          .exec();
        if (execResult === null) continue; // WATCH 被打断：并发写入冲突，重试。
        const execError = execResult.find(([error]) => error !== null)?.[0];
        if (execError) throw new Error(`identity rate429 record failed: ${key}`, { cause: execError });
        return { count, windowStartMs: newWindowStart, cooldownUntilMs: hashNumberOrNull(rawCooldown) };
      }
      throw new Error(`identity rate429 record conflict after ${CAS_MAX_RETRIES + 1} attempts: ${key}`);
    });
  }

  /**
   * 写限速冷却截止并把键 TTL 伸到冷却截止（只伸不缩：冷却与窗口计数同键，缩短会抹掉
   * 窗口数据；用 WATCH/MULTI 防并发 TTL 回退）。冷却截止已过时为 no-op（写过去的时间戳
   * 只会造出无活跃语义的字段，还会给键续命）。
   * watch→exec 段经实例级互斥锁串行（同连接重叠调用的 WATCH 失护，见头注释）。
   */
  async setRate429Cooldown(identityId: string, cooldownUntilMs: number, nowMs: number = Date.now()): Promise<void> {
    const key = this.rate429Key(identityId);
    const remainingMs = cooldownUntilMs - nowMs;
    if (remainingMs <= 0) return;
    return this.withWatchLock(async () => {
      for (let attempt = 0; attempt <= CAS_MAX_RETRIES; attempt += 1) {
        await this.redis.watch(key);
        const pttl = await this.redis.pttl(key);
        const ttlMs = Math.max(pttl > 0 ? pttl : 0, remainingMs);
        const execResult = await this.redis
          .multi()
          .hset(key, 'cooldown_until_ms', String(cooldownUntilMs))
          .pexpire(key, ttlMs)
          .exec();
        if (execResult === null) continue; // WATCH 被打断：并发写入冲突，重试。
        const execError = execResult.find(([error]) => error !== null)?.[0];
        if (execError) throw new Error(`identity rate429 cooldown failed: ${key}`, { cause: execError });
        return;
      }
      throw new Error(`identity rate429 cooldown conflict after ${CAS_MAX_RETRIES + 1} attempts: ${key}`);
    });
  }

  /**
   * 读取 429 快照（展示层修正，绝不回写存储）：窗口已过期时 count 展示为 0；
   * 无任何窗口记录时返回空快照（count=0、windowStartMs=nowMs、cooldownUntilMs=null，
   * 语义为「一个从现在开始的空窗口」）。cooldownUntilMs 原样返回存储值（含已过期的
   * 截止时间），由调用方与 now 比较判断活跃性。
   */
  async getRate429(identityId: string, nowMs: number = Date.now()): Promise<Rate429Snapshot> {
    const key = this.rate429Key(identityId);
    const entries = await this.redis.hgetall(key);
    const count = hashNumberOrNull(entries['count']);
    const windowStart = hashNumberOrNull(entries['window_start_ms']);
    const storedWindowMs = hashNumberOrNull(entries['window_ms']);
    const cooldownUntil = hashNumberOrNull(entries['cooldown_until_ms']);

    if (count === null || windowStart === null || storedWindowMs === null || storedWindowMs <= 0) {
      return { count: 0, windowStartMs: nowMs, cooldownUntilMs: cooldownUntil };
    }
    const windowExpired = nowMs - windowStart >= storedWindowMs;
    return {
      count: windowExpired ? 0 : count,
      windowStartMs: windowExpired ? nowMs : windowStart,
      cooldownUntilMs: cooldownUntil,
    };
  }

  // ---- 粘滞绑定（SET sticky:{callerId}:{sessionDigest}，PX=stickyTtlMs） ----

  /**
   * 粘滞命中续期（harden-dispatch-state-machine D4 / tasks.md 7.1）：对既有绑定键发
   * PEXPIRE 只延长过期时刻，不 GET 不 SET，不改身份绑定、generation 与上游会话标识。
   * 键不存在时 Redis 返回 0，视为 no-op（不报错）；TTL 复用构造注入的 stickyTtlMs。
   * 单命令原子，不进实例互斥锁（不产生 EXEC，见头注释「实例级互斥契约」）。
   */
  async renewStickyBinding(callerId: string, sessionDigest: string): Promise<void> {
    const key = this.stickyKey(callerId, sessionDigest);
    await this.redis.pexpire(key, this.stickyTtlMs);
  }

  /** 写粘滞绑定（整体覆盖）。用 SET ... PX（毫秒精度）：SETEX 只有秒精度，短 TTL 测试会取整为 0。 */
  async setStickyBinding(callerId: string, sessionDigest: string, binding: StickyBinding): Promise<void> {
    const key = this.stickyKey(callerId, sessionDigest);
    await this.redis.set(key, JSON.stringify(binding), 'PX', this.stickyTtlMs);
  }

  /** 读粘滞绑定；不存在或脏数据返回 null。 */
  async getStickyBinding(callerId: string, sessionDigest: string): Promise<StickyBinding | null> {
    const key = this.stickyKey(callerId, sessionDigest);
    const parsed = this.parseJson(await this.redis.get(key), key, 'sticky binding');
    if (parsed === null) return null;
    if (!isStickyBinding(parsed)) {
      this.logger?.warn({ key, kind: 'sticky binding' }, 'sticky binding value failed shape check; treated as empty');
      return null;
    }
    return parsed;
  }

  /** 清除粘滞绑定（DEL 天然幂等：键不存在时 no-op）。 */
  async clearStickyBinding(callerId: string, sessionDigest: string): Promise<void> {
    const key = this.stickyKey(callerId, sessionDigest);
    await this.redis.del(key);
  }
}
