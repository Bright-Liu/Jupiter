import type { Redis } from 'ioredis';

import type { PaygPolicyRepository, PaygPolicyRecord } from './policy-repository.js';
import type { PaygSettingsRepository, PaygSettingsRecord } from './settings-repository.js';

/**
 * PAYG 配置快照（add-payg-fallback-guard tasks 3.5 前置件，design 6.4「配置传播」）。
 *
 * 职责：进程内缓存 payg_settings 单行与按 policyId 的 payg_fallback_policies 读取，
 * 让编排器每请求的授权判定不落 PG 热路径。缓存策略按 design 6.4 双轨：
 * - TTL：缓存存活期由构造参数 ttlMs 控制（PAYG_CONFIG_CACHE_TTL_MS，缺省 2000ms，
 *   design 6.4 要求普通设置的进程内快照 ≤ 2 秒）；过期后下一次读回源 PG。
 * - pub/sub 失效：订阅 `payg:config_changed` 频道，收到任何消息（本类不解析载荷，
 *   管理面写操作后 PUBLISH 即失效）立即清空两份缓存，下读回源。
 *
 * 连接纪律（design 6.4「一 store 一连接」）：ioredis 的订阅会独占连接（进入 subscriber
 * 模式后普通命令不可用），因此订阅必须用构造传入的专用连接；装配层（payg-assembly.ts）
 * 保证这条连接只喂给本类，本类只 .subscribe + 'message' 监听，绝不发布、绝不发普通命令。
 *
 * 失败语义（fail-open 于缓存新鲜度，判定本身仍 fail closed）：订阅失败（启动时 Redis
 * 不可达、连接断开重试失败）只记 warn 并降级为纯 TTL 缓存——最坏情况是配置变更后
 * ttlMs 内各副本仍用旧值；授权判定与 kill 强读的 fail closed 语义不受影响。
 * settings/policy 的 PG 读失败原样上抛给调用方（编排器 catch 后拒绝兜底并继续原
 * 失败终态，不把 PG 故障伪装成「未授权」计数）。
 */

/** 配置失效频道名（design 6.1/6.4）：管理面写 settings/policy/kill 后 PUBLISH。 */
export const PAYG_CONFIG_CHANGED_CHANNEL = 'payg:config_changed';

/** 快照构造依赖。 */
export interface PaygConfigSnapshotDeps {
  /** payg_settings 数据访问（PG）；缓存过期后的回源端口。 */
  settings: PaygSettingsRepository;
  /** payg_fallback_policies 数据访问（PG）；缓存过期后的回源端口。 */
  policies: PaygPolicyRepository;
  /**
   * 订阅专用 ioredis 连接（装配层保证独占）：只用于 subscribe + message 监听。
   * 本类不 quit、不断开（关停由装配层统一负责）。
   */
  redis: Redis;
  /** 缓存 TTL（毫秒）；design 6.4 要求 ≤ 2000。 */
  ttlMs: number;
  /** 结构化日志最小面（pino Logger 结构性满足；缺省时降级静默）。 */
  logger?: PaygSnapshotLogger;
}

/** 日志最小面：订阅降级与失效事件只到 warn/debug。 */
export interface PaygSnapshotLogger {
  warn(obj: object, msg: string): void;
  debug?(obj: object, msg: string): void;
}

/** 带取数时刻的缓存条目。 */
interface CacheEntry<T> {
  readonly value: T;
  readonly fetchedAtMs: number;
}

export class PaygConfigSnapshot {
  private readonly settingsRepo: PaygSettingsRepository;
  private readonly policiesRepo: PaygPolicyRepository;
  private readonly redis: Redis;
  private readonly ttlMs: number;
  private readonly logger: PaygSnapshotLogger | undefined;

  private settingsCache: CacheEntry<PaygSettingsRecord | null> | undefined;
  private policyCaches = new Map<string, CacheEntry<PaygPolicyRecord | null>>();
  /** 订阅是否处于生效状态（失败降级后为 false；重连成功可恢复）。 */
  private subscribed = false;

  constructor(deps: PaygConfigSnapshotDeps) {
    if (!Number.isFinite(deps.ttlMs) || deps.ttlMs <= 0) {
      throw new Error(`payg config snapshot ttlMs must be a positive finite number, got '${String(deps.ttlMs)}'`);
    }
    this.settingsRepo = deps.settings;
    this.policiesRepo = deps.policies;
    this.redis = deps.redis;
    this.ttlMs = deps.ttlMs;
    this.logger = deps.logger;
    this.setupSubscription();
  }

  /**
   * 订阅失效频道。ioredis subscribe 在连接未就绪时立即失败（装配用
   * createAdmissionRedis：enableOfflineQueue=false + commandTimeout），失败不阻断
   * 装配：记 warn 后降级纯 TTL；每次连接 'ready'（含重连）再补一次订阅尝试，
   * 让「启动早于 Redis 就绪」的部署形态也能自动恢复失效通道。
   */
  private setupSubscription(): void {
    this.redis.on('message', (channel: string) => {
      if (channel !== PAYG_CONFIG_CHANGED_CHANNEL) return;
      this.invalidate();
      this.logger?.debug?.({ channel }, 'payg config snapshot invalidated by pub/sub');
    });
    this.redis.on('ready', () => {
      void this.trySubscribe();
    });
    void this.trySubscribe();
  }

  /** 尽力订阅：失败只 warn（首次）或静默（重连补试），绝不向上抛。 */
  private async trySubscribe(): Promise<void> {
    try {
      await this.redis.subscribe(PAYG_CONFIG_CHANGED_CHANNEL);
      this.subscribed = true;
    } catch (error) {
      if (!this.subscribed) {
        // 首次失败才 warn：重连期的反复失败由连接层 error 日志承载，避免刷屏。
        this.logger?.warn({ err: error }, 'payg config pub/sub subscribe failed; degrading to TTL-only cache');
      }
    }
  }

  /** 清空全部缓存（settings 与所有 policy 条目）；pub/sub 消息与管理面测试共用。 */
  invalidate(): void {
    this.settingsCache = undefined;
    this.policyCaches.clear();
  }

  /** 缓存条目是否过期（TTL 双轨之主轨）。 */
  private isStale(entry: CacheEntry<unknown> | undefined, nowMs: number): boolean {
    if (entry === undefined) return true;
    return nowMs - entry.fetchedAtMs >= this.ttlMs;
  }

  /**
   * 读全局设置（单行）；行缺失返回 null（判定层按 disabled 处理）。
   * 缓存过期后回源 PG；PG 抛错原样上抛（编排器 catch 后拒绝兜底）。
   */
  async getSettings(nowMs: number = Date.now()): Promise<PaygSettingsRecord | null> {
    if (this.isStale(this.settingsCache, nowMs)) {
      const value = await this.settingsRepo.get();
      this.settingsCache = { value, fetchedAtMs: nowMs };
    }
    // 上面回源后必非空；断言只为收窄类型。
    return this.settingsCache!.value;
  }

  /** 读单个 policy；行缺失返回 null（判定层按 policy_missing 处理）。 */
  async getPolicy(policyId: string, nowMs: number = Date.now()): Promise<PaygPolicyRecord | null> {
    const cached = this.policyCaches.get(policyId);
    if (this.isStale(cached, nowMs)) {
      const value = await this.policiesRepo.findByPolicyId(policyId);
      this.policyCaches.set(policyId, { value, fetchedAtMs: nowMs });
    }
    return this.policyCaches.get(policyId)!.value;
  }

  /**
   * 便捷读：全局开关布尔值（行缺失=false）。周期 gauge 刷新与轻量探测用，
   * 不参与授权判定主链（主链走 getSettings 保留完整记录）。
   */
  async getEnabledGaugeValue(nowMs: number = Date.now()): Promise<0 | 1> {
    const settings = await this.getSettings(nowMs);
    return settings !== null && settings.enabled ? 1 : 0;
  }
}
