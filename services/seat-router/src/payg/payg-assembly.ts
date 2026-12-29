import type { Registry } from 'prom-client';
import type { Pool } from 'pg';

import { createAdmissionRedis } from '../admission/redis.js';
import type { AppConfig } from '../config.js';
import { LedgerClient, createLedgerPool } from '@jupiter/ledger-client';

import { BudgetStore } from './budget-store.js';
import { PAYG_CONFIG_CHANGED_CHANNEL, PaygConfigSnapshot } from './config-snapshot.js';
import { GeminiDevProvider } from './gemini-dev-provider.js';
import { FallbackOrchestrator } from './fallback-orchestrator.js';
import { PaygLedgerSink } from './payg-ledger-sink.js';
import { PaygMetrics } from './payg-metrics.js';
import { PaygPolicyRepository } from './policy-repository.js';
import { PaygSettingsRepository } from './settings-repository.js';
import { SchedulingEventRepository } from '../scheduling/scheduling-event-repository.js';

/**
 * PAYG 兜底装配（add-payg-fallback-guard tasks 2.7 + 3.5 装配面，design 6.4/9.1）。
 *
 * 装配开关：config.paygFallbackEnabled=false 时返回 undefined（零装配、零连接、
 * 零定时器）——chat handler 的 deps.fallback 保持缺省，兜底分支按「未启用」拒绝，
 * 满足验收红线「默认零付费流量」的装配层保证。
 *
 * 启用时的组件与连接纪律（design 6.4「一 store 一连接」）：
 * - paygRedis：预算/kill 专用连接（BudgetStore 独占使用，Lua 脚本注册在其上）；
 * - subscriberRedis：配置失效频道订阅专用连接（ioredis 订阅独占连接，绝不复用）；
 * - ledgerPool：台账写入独立连接池（search_path=seat_ledger，来自
 *   shared/ledger-client 的 createLedgerPool）；与平台 seat_control 池隔离。
 *   LedgerClient 只做「校验后入队、批量 flush 写 seat_ledger.attempts」，表结构归
 *   complete-ledger-pipeline 的迁移（串行合并点：channel3 列与本装配的契约扩展
 *   同一 change 交付，attempts 表 NOT NULL 身份列由该 pipeline 放宽/占位）。
 * - provider：仅 paygProvider==='gemini-dev' 且 GEMINI_API_KEY 存在时装配
 *   GeminiDevProvider；vertex 未实施（用户门 BLOCKED-ON-USER，tasks 2.6），配置
 *   vertex 时 warn 并保持 provider=undefined（编排器走 fail-closed「未配置」分支，
 *   绝不启动失败，保持默认部署零配置可启动）。
 * - gauge 刷新定时器：每 30s 把快照 enabled 与 kill 状态整值 set 进
 *   jupiter_payg_enabled / jupiter_payg_kill_switch（tasks 4.5 的周期刷新面）。
 *
 * 关停（design 9.3/9.1 顺序由 server.ts 的 createShutdownRunner 编排）：
 * stop() 清 gauge 定时器 + LedgerClient.close()（尽力 flush 台账队列）+
 * 台账池 end；两条 Redis 连接与池的 quit 由 server.ts 关停序列统一处理
 * （payg 组件置于 capacity Redis 之后、pool 之前）。
 *
 * 管理面桥：adminBridge 携带 payg 管理路由（admin/payg-routes.ts）需要的运行时
 * 组件（预算存储/快照/指标/两个仓库/配置失效广播）；server.ts 在 PAYG 启用时用
 * registerPaygAdminRoutes 消费（评审 P2：此前只装配编排器、管理面从未注册）。
 */

/** 关停所需的 Redis 最小结构面（与 server.ts ShutdownRedis 同形，结构化满足）。 */
export interface PaygRedisHandle {
  quit(): Promise<unknown>;
  disconnect(): void;
}

/** PAYG 关停组件（server.ts ShutdownComponents.payg 的形态）。 */
export interface PaygFallbackComponents {
  /** 清 gauge 定时器、关台账客户端（尽力 flush）并关闭台账池；幂等。 */
  stop(): Promise<void>;
  /** 预算/kill 专用 Redis 连接（关停序列 quit）。 */
  redis: PaygRedisHandle;
  /** 配置失效订阅专用 Redis 连接（关停序列 quit）。 */
  subscriberRedis: PaygRedisHandle;
}

/** 装配产物：编排器（注入 chat handler deps.fallback）+ 关停组件 + 管理面桥。 */
export interface PaygFallbackAssembly extends PaygFallbackComponents {
  orchestrator: FallbackOrchestrator;
  /**
   * payg 管理路由的运行时组件桥（server.ts 接线 registerPaygAdminRoutes 的数据源；
   * 评审 P2：此前从未接线，settings/policies/budget/kill-switch 四组管理 API
   * 只存在于代码与测试，线上不可达）。
   */
  adminBridge: {
    budget: BudgetStore;
    snapshot: PaygConfigSnapshot;
    metrics: PaygMetrics;
    settings: PaygSettingsRepository;
    policies: PaygPolicyRepository;
    /** kill/settings 写后的配置失效广播（发布走 budget 同款连接；订阅连接只读）。 */
    notifyConfigChange: () => Promise<void>;
  };
}

/** 装配依赖（server.ts 传入）。 */
export interface AssemblePaygFallbackDeps {
  config: AppConfig;
  /** 平台 seat_control 连接池（settings/policies 仓库的数据面）。 */
  pool: Pool;
  /** 结构化日志（脱敏管道已由 createPinoLogger 保证）。 */
  logger: {
    warn(obj: object, msg: string): void;
    debug(obj: object, msg: string): void;
  };
  /** Prometheus 注册表（ServiceMetrics.registry 同口输出）。 */
  registry: Registry;
}

/** gauge 刷新周期（毫秒）：tasks 4.5「周期刷新」，30s 足够告警规则消费。 */
const PAYG_GAUGE_REFRESH_INTERVAL_MS = 30_000;

/** 台账 origin.project_ref 占位（实施定案：GCP 项目决策属用户门，真值后续由部署侧注入）。
 * 导出供集成测试与后续台账波次复用同一占位常量，避免字面量漂移。 */
export const PAYG_PROJECT_REF_PLACEHOLDER = 'unknown-project';

/** 台账 origin.credential_ref 的 Secret 键引用名（绝不含凭据值，design 7.3）。同上导出复用。 */
export const PAYG_CREDENTIAL_REF = 'secret:seat-router-secret/GEMINI_API_KEY';

/**
 * 装配 PAYG 兜底栈；总闸关闭时返回 undefined（零装配）。
 * 本函数不抛错（连接懒建、订阅失败在快照内降级），保证「开关 true 但基础设施
 * 未就绪」也不阻断服务启动；运行期故障由编排器逐请求 fail closed 兜底。
 */
export function assemblePaygFallback(deps: AssemblePaygFallbackDeps): PaygFallbackAssembly | undefined {
  const { config, pool, logger, registry } = deps;
  if (!config.paygFallbackEnabled) {
    return undefined;
  }

  // 两条专用 Redis 连接（一 store 一连接；createAdmissionRedis 自带 error 监听与重连）。
  const paygRedis = createAdmissionRedis(config.redisUrl, logger);
  const subscriberRedis = createAdmissionRedis(config.redisUrl, logger);

  // 台账独立池 + 队列客户端（flush 失败经 onError 进结构化日志，绝不打断响应回程）。
  const ledgerPool = createLedgerPool(config.databaseUrl);
  const ledgerClient = new LedgerClient(ledgerPool, {
    onError: (error) => {
      logger.warn({ err: error }, 'payg ledger client write failed');
    },
  });

  // 仓库与快照（settings/policies 走平台池；快照订阅走专用连接）。
  const settingsRepository = new PaygSettingsRepository(pool);
  const policyRepository = new PaygPolicyRepository(pool);
  const snapshot = new PaygConfigSnapshot({
    settings: settingsRepository,
    policies: policyRepository,
    redis: subscriberRedis,
    ttlMs: config.paygConfigCacheTtlMs,
    logger,
  });

  // provider：只实施 Gemini Developer API（vertex 用户门未解除，见文件头）。
  let provider: GeminiDevProvider | undefined;
  if (config.paygProvider === 'gemini-dev') {
    if (config.geminiApiKey !== undefined && config.geminiApiKey.length > 0) {
      provider = new GeminiDevProvider({
        apiKey: config.geminiApiKey,
        onDebugDroppedFields: (event) => {
          logger.debug({ ...event }, 'payg request translation dropped unsupported fields');
        },
      });
    } else {
      // 无凭据不装配：编排器走 fail-closed「未配置」分支而非启动失败（tasks 2.7）。
      logger.warn({}, 'payg fallback enabled but GEMINI_API_KEY is not set; provider stays unassembled');
    }
  } else {
    logger.warn(
      { provider: config.paygProvider },
      'payg provider vertex is not implemented in phase 1 (BLOCKED-ON-USER); provider stays unassembled'
    );
  }

  const budget = new BudgetStore({ redis: paygRedis, logger });
  const metrics = new PaygMetrics({ registry });
  // 预算告警事件仓库（tasks 4.4「二选一」的复用项）：复用 scheduling_events（kind=
  // payg_near_limit / payg_hard_stop），零新迁移；写失败经编排器只 warn。
  const schedulingEvents = new SchedulingEventRepository(pool);
  const ledger = new PaygLedgerSink(async (event) => {
    // completeAttempt：校验后入队、fire-and-forget（落库由 flush 循环异步完成，
    // 响应回程不等台账落库；LedgerValidationError 已在 sink 构造期拦截）。
    ledgerClient.completeAttempt(event);
  });

  const orchestrator = new FallbackOrchestrator({
    envEnabled: config.paygFallbackEnabled,
    provider,
    snapshot,
    budget,
    metrics,
    ledger,
    alertEvents: (input) =>
      schedulingEvents.append({
        kind: input.kind,
        ...(input.callerId !== undefined ? { callerId: input.callerId } : {}),
        ...(input.correlationId !== undefined ? { correlationId: input.correlationId } : {}),
        ...(input.details !== undefined ? { details: input.details } : {}),
      }),
    timeoutMs: config.paygUpstreamTimeoutMs,
    projectRef: PAYG_PROJECT_REF_PLACEHOLDER,
    credentialRef: PAYG_CREDENTIAL_REF,
    logger,
  });

  // kill switch 持久轨重播（评审 P2）：Redis kill 键无持久化保证，Redis 清空/重启后
  // PG payg_settings.kill_switch 的全停意图会静默失效。每拍（含装配后首轮）单向
  // 补位——PG=true 而 Redis 未置位即 setKill；PG=false/行缺失绝不主动 clear（撤销
  // 只走管理 API 显式路径，避免误清应急全停）。失败只 warn，不影响 gauge 主流程。
  const replayPersistedKill = async (): Promise<void> => {
    try {
      const record = await settingsRepository.get();
      if (record?.killSwitch !== true) return;
      const kill = await budget.getKill();
      if (!kill.active) {
        await budget.setKill('restored from persistent kill_switch (redis track lost)');
        logger.warn({}, 'payg kill switch restored from pg kill_switch; redis track was inactive');
      }
    } catch (error) {
      logger.warn({ err: error }, 'payg kill switch pg-track replay failed');
    }
  };

  // 周期 gauge 刷新（tasks 4.5）：enabled 取快照，kill 走强读（失败记 0 并 warn——
  // gauge 只服务告警规则，与逐请求判定互不影响）。
  let refreshTimer: NodeJS.Timeout | undefined;
  let refreshInFlight = false;
  const refreshGauges = async (): Promise<void> => {
    if (refreshInFlight) return;
    refreshInFlight = true;
    try {
      await replayPersistedKill();
      metrics.setEnabled(await snapshot.getEnabledGaugeValue());
      try {
        metrics.setKillSwitch((await budget.getKill()).active ? 1 : 0);
      } catch (error) {
        logger.warn({ err: error }, 'payg kill gauge refresh failed; keeping previous value');
      }
    } catch (error) {
      logger.warn({ err: error }, 'payg enabled gauge refresh failed; keeping previous value');
    } finally {
      refreshInFlight = false;
    }
  };
  void refreshGauges();
  refreshTimer = setInterval(() => {
    void refreshGauges();
  }, PAYG_GAUGE_REFRESH_INTERVAL_MS);
  refreshTimer.unref();

  let stopped = false;
  return {
    orchestrator,
    adminBridge: {
      budget,
      snapshot,
      metrics,
      settings: settingsRepository,
      policies: policyRepository,
      // 配置失效广播（评审 P2 管理面接线配套）：路由写成功后调用，各副本快照收
      // 到消息即失效缓存（TTL 兜底不变）。发布走 budget 同款连接——订阅连接纪律
      // 是「只 subscribe + message 监听，绝不发布」，不能共用。
      notifyConfigChange: async (): Promise<void> => {
        await paygRedis.publish(PAYG_CONFIG_CHANGED_CHANNEL, 'payg_config_changed');
      },
    },
    redis: paygRedis,
    subscriberRedis,
    stop: async (): Promise<void> => {
      if (stopped) return;
      stopped = true;
      if (refreshTimer !== undefined) {
        clearInterval(refreshTimer);
        refreshTimer = undefined;
      }
      await ledgerClient.close();
      await ledgerPool.end();
    },
  };
}
