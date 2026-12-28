import { Counter, Gauge, Histogram, type Registry } from 'prom-client';

import { findMetricDefinition, metricNameSchema } from '@jupiter/contracts';

/**
 * PAYG 指标（add-payg-fallback-guard tasks.md 4.5，design 7.2 指标表逐行落地）。
 *
 * 八个指标名全部逐字取自 shared/contracts 的 METRIC_CATALOG（服务内不私造 jupiter_ 新名，
 * 增补需走 OpenSpec 契约变更）；构造时照 observability/metrics.ts 与
 * scheduling/reliability-metrics.ts 的守护写法做两层 fail-fast：
 * 1. 逐名过 metricNameSchema 并查 findMetricDefinition（未登记名直接抛错）；
 * 2. 逐名比对契约声明的标签与本类实际使用的标签（漂移即抛错）。
 *
 * 标签双闸（照 reliability-metrics 同款）：result/type/kind/period 用 TS 联合类型收窄
 * 调用方（第一道闸），运行时白名单校验拦截 JS 调用方或未来接线方传错值（第二道闸，
 * 越界值抛错不静默——契约只冻结标签名，取值白名单在本类与契约 description 一致）。
 *
 * 标签值纪律（design 7.2 原文，红线）：只用 caller_id、policy_id、授权 model pattern
 * （调用方必须传编排器解析后的授权 pattern，绝不传客户端原始模型串）与有界枚举；
 * 绝不含密钥、项目数字 ID、提示词正文或任何资源名。本类不做标签值脱敏——脱敏是
 * 调用方纪律，这里用类型与白名单把取值空间压到有界集。
 *
 * 计数/置数语义：
 * - fallback_total 在编排器每个终态恰好 +1（result 取值见 PAYG_FALLBACK_RESULTS，
 *   与契约 description 的白名单逐字一致）；
 * - duration_ms 观测每次付费上游调用的墙钟耗时（毫秒桶，成功失败都观测）；
 * - usage_ratio/tokens_used/spend 三个 gauge 在快照刷新（预留/结算/周期）时整值 set；
 * - enabled/kill_switch 两个无标签 gauge 在配置变更与周期刷新时 set（tasks 4.5）；
 * - alerts_total 对每条告警事件 +1（type 白名单 near_limit/hard_stop/config_enabled）。
 *
 * 连接纪律：Registry 由调用方注入（生产传 ServiceMetrics.registry 同口，测试传独立
 * Registry），本类不建注册表、不持有观测间的本地状态。
 */

/** 八个注册指标的常量名；构造时对照契约注册表校验。 */
export const PAYG_METRIC_NAMES = {
  /** 兜底尝试计数（labels=caller_id/model/policy_id/result）。 */
  fallbackTotal: 'jupiter_payg_fallback_total',
  /** 付费上游耗时（labels=caller_id/model/result）。 */
  fallbackDurationMs: 'jupiter_payg_fallback_duration_ms',
  /** 预算用量比（labels=policy_id/period），告警主指标。 */
  budgetUsageRatio: 'jupiter_payg_budget_usage_ratio',
  /** 预算窗口 token 计数（labels=policy_id/period/kind）。 */
  budgetTokensUsed: 'jupiter_payg_budget_tokens_used',
  /** 平台估算花费（labels=policy_id/period；仅配置静态单价表时产出，非 GCP 账单数字）。 */
  spendMicroUsd: 'jupiter_payg_spend_micro_usd',
  /** 全局开关状态（无标签，0/1）。 */
  enabled: 'jupiter_payg_enabled',
  /** kill switch 状态（无标签，0/1）。 */
  killSwitch: 'jupiter_payg_kill_switch',
  /** 告警事件计数（labels=type）。 */
  alertsTotal: 'jupiter_payg_alerts_total',
} as const;

/** 兜底结果白名单：与契约 description 逐字一致（design 7.2 的有界集）。 */
export const PAYG_FALLBACK_RESULTS = [
  'success',
  'budget_denied',
  'kill_switch',
  'unauthorized',
  'provider_auth_error',
  'provider_rate_limited',
  'provider_error',
  'provider_timeout',
  'invalid_request',
] as const;
export type PaygFallbackResult = (typeof PAYG_FALLBACK_RESULTS)[number];

/** 预算周期白名单（design 7.2：period=day/month）。 */
export const PAYG_PERIODS = ['day', 'month'] as const;
export type PaygPeriod = (typeof PAYG_PERIODS)[number];

/** token 计数种类白名单（design 7.2：kind=used/reserved）。 */
export const PAYG_TOKEN_KINDS = ['used', 'reserved'] as const;
export type PaygTokenKind = (typeof PAYG_TOKEN_KINDS)[number];

/** 告警类型白名单（design 7.2：near_limit/hard_stop/config_enabled）。 */
export const PAYG_ALERT_TYPES = ['near_limit', 'hard_stop', 'config_enabled'] as const;
export type PaygAlertType = (typeof PAYG_ALERT_TYPES)[number];

/**
 * 耗时直方图桶（毫秒）：覆盖「快路径 <100ms → 上游超时上限 60s」的量级
 * （PAYG_UPSTREAM_TIMEOUT_MS 缺省 60000，最大桶取其缺省值）。
 */
export const PAYG_DURATION_BUCKETS_MS = [10, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000, 60000];

/** 构造依赖：Prometheus 注册表（生产传装配层注册表，测试传独立 Registry）。 */
export interface PaygMetricsDeps {
  registry: Registry;
}

/** 兜底尝试计数入参：model 必须是授权 pattern（非客户端原始模型串，见头注释红线）。 */
export interface FallbackObservation {
  readonly callerId: string;
  readonly model: string;
  readonly policyId: string;
  readonly result: PaygFallbackResult;
}

/** 耗时观测入参：durationMs 为付费上游调用的墙钟毫秒数（>= 0 有限数）。 */
export interface DurationObservation {
  readonly callerId: string;
  readonly model: string;
  readonly result: PaygFallbackResult;
  readonly durationMs: number;
}

export class PaygMetrics {
  private readonly fallbackTotal: Counter<string>;
  private readonly fallbackDuration: Histogram<string>;
  private readonly usageRatio: Gauge<string>;
  private readonly tokensUsed: Gauge<string>;
  private readonly spendMicroUsd: Gauge<string>;
  private readonly enabled: Gauge<string>;
  private readonly killSwitch: Gauge<string>;
  private readonly alertsTotal: Counter<string>;

  constructor(deps: PaygMetricsDeps) {
    // 契约守护第一层：名字必须已登记（未登记名直接抛错，防止私造名悄悄上线）。
    for (const name of Object.values(PAYG_METRIC_NAMES)) {
      if (!metricNameSchema.safeParse(name).success || findMetricDefinition(name) === undefined) {
        throw new Error(`metric ${name} is not registered in @jupiter/contracts METRIC_CATALOG`);
      }
    }
    // 契约守护第二层：注册表声明的标签必须与本类实际使用的标签一致（漂移即抛错）。
    const expectedLabels: Readonly<Record<string, readonly string[]>> = {
      [PAYG_METRIC_NAMES.fallbackTotal]: ['caller_id', 'model', 'policy_id', 'result'],
      [PAYG_METRIC_NAMES.fallbackDurationMs]: ['caller_id', 'model', 'result'],
      [PAYG_METRIC_NAMES.budgetUsageRatio]: ['policy_id', 'period'],
      [PAYG_METRIC_NAMES.budgetTokensUsed]: ['policy_id', 'period', 'kind'],
      [PAYG_METRIC_NAMES.spendMicroUsd]: ['policy_id', 'period'],
      [PAYG_METRIC_NAMES.enabled]: [],
      [PAYG_METRIC_NAMES.killSwitch]: [],
      [PAYG_METRIC_NAMES.alertsTotal]: ['type'],
    };
    for (const [name, labels] of Object.entries(expectedLabels)) {
      const definition = findMetricDefinition(name);
      if (definition === undefined) {
        throw new Error('payg metric definitions disappeared from METRIC_CATALOG');
      }
      if (definition.labels.join(',') !== labels.join(',')) {
        throw new Error(`${name} labels drifted in METRIC_CATALOG: ${definition.labels.join(',')}`);
      }
    }

    this.fallbackTotal = new Counter({
      name: PAYG_METRIC_NAMES.fallbackTotal,
      help: 'PAYG 兜底尝试计数，result 白名单 success/budget_denied/kill_switch/unauthorized/provider_auth_error/provider_rate_limited/provider_error/provider_timeout/invalid_request',
      labelNames: ['caller_id', 'model', 'policy_id', 'result'],
      registers: [deps.registry],
    });
    this.fallbackDuration = new Histogram({
      name: PAYG_METRIC_NAMES.fallbackDurationMs,
      help: 'PAYG 付费上游调用耗时（毫秒），按 result 区分成败',
      labelNames: ['caller_id', 'model', 'result'],
      buckets: PAYG_DURATION_BUCKETS_MS,
      registers: [deps.registry],
    });
    this.usageRatio = new Gauge({
      name: PAYG_METRIC_NAMES.budgetUsageRatio,
      help: 'PAYG 预算用量比（已用+预留 / 上限），period 取 day/month，预算告警主指标',
      labelNames: ['policy_id', 'period'],
      registers: [deps.registry],
    });
    this.tokensUsed = new Gauge({
      name: PAYG_METRIC_NAMES.budgetTokensUsed,
      help: 'PAYG 预算窗口 token 计数，period 取 day/month，kind 取 used/reserved',
      labelNames: ['policy_id', 'period', 'kind'],
      registers: [deps.registry],
    });
    this.spendMicroUsd = new Gauge({
      name: PAYG_METRIC_NAMES.spendMicroUsd,
      help: 'PAYG 平台估算花费（微美元，静态单价表估算；非 GCP 官方账单数字）',
      labelNames: ['policy_id', 'period'],
      registers: [deps.registry],
    });
    this.enabled = new Gauge({
      name: PAYG_METRIC_NAMES.enabled,
      help: 'PAYG 兜底全局开关状态（0=关 1=开）；开关规则需求交 add-observability-stack',
      registers: [deps.registry],
    });
    this.killSwitch = new Gauge({
      name: PAYG_METRIC_NAMES.killSwitch,
      help: 'PAYG kill switch 状态（0=正常 1=全停）；kill 告警规则需求交 add-observability-stack',
      registers: [deps.registry],
    });
    this.alertsTotal = new Counter({
      name: PAYG_METRIC_NAMES.alertsTotal,
      help: 'PAYG 告警事件计数，type 白名单 near_limit/hard_stop/config_enabled',
      labelNames: ['type'],
      registers: [deps.registry],
    });
  }

  /** 兜底尝试 +1（编排器每个终态恰好调用一次；result 双闸）。 */
  incFallback(observation: FallbackObservation): void {
    this.assertNonEmptyLabel('caller_id', observation.callerId);
    this.assertNonEmptyLabel('model', observation.model);
    this.assertNonEmptyLabel('policy_id', observation.policyId);
    this.assertWhitelist(PAYG_FALLBACK_RESULTS, observation.result, 'payg fallback result');
    this.fallbackTotal.inc({
      caller_id: observation.callerId,
      model: observation.model,
      policy_id: observation.policyId,
      result: observation.result,
    });
  }

  /** 付费上游耗时观测（成功失败都观测；durationMs 必须 >= 0 的有限数）。 */
  observeDuration(observation: DurationObservation): void {
    this.assertNonEmptyLabel('caller_id', observation.callerId);
    this.assertNonEmptyLabel('model', observation.model);
    this.assertWhitelist(PAYG_FALLBACK_RESULTS, observation.result, 'payg fallback result');
    if (!Number.isFinite(observation.durationMs) || observation.durationMs < 0) {
      throw new Error(
        `payg fallback durationMs must be a non-negative finite number, got '${String(observation.durationMs)}'`
      );
    }
    this.fallbackDuration.observe(
      { caller_id: observation.callerId, model: observation.model, result: observation.result },
      observation.durationMs
    );
  }

  /** 预算用量比整值 set（比值=（已用+预留）/上限；有限非负数，上限未配置时不置数）。 */
  setUsageRatio(policyId: string, period: PaygPeriod, ratio: number): void {
    this.assertNonEmptyLabel('policy_id', policyId);
    this.assertWhitelist(PAYG_PERIODS, period, 'payg budget period');
    if (!Number.isFinite(ratio) || ratio < 0) {
      throw new Error(`payg budget usage ratio must be a non-negative finite number, got '${String(ratio)}'`);
    }
    this.usageRatio.set({ policy_id: policyId, period }, ratio);
  }

  /** 窗口 token 计数整值 set（kind=used/reserved；非负整数）。 */
  setTokensUsed(policyId: string, period: PaygPeriod, kind: PaygTokenKind, value: number): void {
    this.assertNonEmptyLabel('policy_id', policyId);
    this.assertWhitelist(PAYG_PERIODS, period, 'payg budget period');
    this.assertWhitelist(PAYG_TOKEN_KINDS, kind, 'payg token kind');
    if (!Number.isInteger(value) || value < 0) {
      throw new Error(`payg budget tokens value must be a non-negative integer, got '${String(value)}'`);
    }
    this.tokensUsed.set({ policy_id: policyId, period, kind }, value);
  }

  /** 平台估算花费整值 set（微美元；仅配置静态单价表时被调用，有限非负数）。 */
  setSpendMicroUsd(policyId: string, period: PaygPeriod, value: number): void {
    this.assertNonEmptyLabel('policy_id', policyId);
    this.assertWhitelist(PAYG_PERIODS, period, 'payg budget period');
    if (!Number.isFinite(value) || value < 0) {
      throw new Error(`payg spend micro usd must be a non-negative finite number, got '${String(value)}'`);
    }
    this.spendMicroUsd.set({ policy_id: policyId, period }, value);
  }

  /** 全局开关状态 set（0=关 1=开；配置变更与周期刷新时调用）。 */
  setEnabled(value: 0 | 1): void {
    this.enabled.set(value);
  }

  /** kill switch 状态 set（0=正常 1=全停；配置变更与周期刷新时调用）。 */
  setKillSwitch(value: 0 | 1): void {
    this.killSwitch.set(value);
  }

  /** 告警事件 +1（type 双闸：near_limit/hard_stop/config_enabled）。 */
  incAlert(type: PaygAlertType): void {
    this.assertWhitelist(PAYG_ALERT_TYPES, type, 'payg alert type');
    this.alertsTotal.inc({ type });
  }

  /** 运行时白名单第二道闸：越界标签值抛错不静默（绝不产出孤儿序列）。 */
  private assertWhitelist(allowed: readonly string[], value: string, kind: string): void {
    if (!allowed.includes(value)) {
      throw new Error(`${kind} must be one of [${allowed.join(', ')}], got '${String(value)}'`);
    }
  }

  /** 标签值下限闸：空串标签是接线事故（基数与可读性双输），构造面尽早暴露。 */
  private assertNonEmptyLabel(name: string, value: string): void {
    if (typeof value !== 'string' || value.length === 0) {
      throw new Error(`payg metric label ${name} must be a non-empty string`);
    }
  }
}
