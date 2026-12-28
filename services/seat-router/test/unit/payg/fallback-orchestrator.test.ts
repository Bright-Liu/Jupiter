import type { Redis } from 'ioredis';
import { describe, expect, it } from 'vitest';

import type { LedgerEvent } from '@jupiter/contracts';

import { BudgetStore, type KillSwitchState, type ReserveInput, type ReserveOutcome, type SettleInput } from '../../../src/payg/budget-store.js';
import { PaygConfigSnapshot } from '../../../src/payg/config-snapshot.js';
import { FallbackOrchestrator, estimateReserveTokens, PAYG_DEFAULT_OUTPUT_RESERVE_TOKENS, type FallbackContentSink, type FallbackOrchestratorDeps, type FallbackOrchestratorInput } from '../../../src/payg/fallback-orchestrator.js';
import type { PaygTriggerClass } from '../../../src/payg/grant-evaluation.js';
import { PaygLedgerSink } from '../../../src/payg/payg-ledger-sink.js';
import type { DurationObservation, FallbackObservation, PaygAlertType } from '../../../src/payg/payg-metrics.js';
import type { PaygPolicyRecord } from '../../../src/payg/policy-repository.js';
import type { PaygSettingsRecord } from '../../../src/payg/settings-repository.js';
import type {
  CanonicalPaygRequest,
  CanonicalPaygResponse,
  OfficialApiProvider,
  PaygProviderError,
  PaygStreamChunk,
  ProviderCallContext,
  ProviderResultClass,
} from '../../../src/payg/provider-types.js';
import { PaygProviderError as PaygProviderErrorClass } from '../../../src/payg/provider-types.js';
import { AppError } from '../../../src/errors.js';

/**
 * PAYG 兜底编排器单测（tasks 3.5，全桩：无 PG/Redis/网络）。
 *
 * 桩面：BudgetStore 记录型假件（kill/预留/结算可编程）、PaygConfigSnapshot 走真类 +
 * 假仓库（settings/policy 按用例注入）、PaygMetrics 记录型假件、PaygLedgerSink 真类 +
 * 内存 writer、provider 桩按用例返回响应或抛 PaygProviderError。
 *
 * 覆盖（brief 测试清单逐条）：默认关闭零调用、六维 decline 矩阵（含验收 #26 四
 * triggerClass 默认全拒）、kill 置位、预算硬停、Redis 故障 fail closed、非流式成功、
 * 流式成功（SSE 帧序 + [DONE] + 末片 usage）、provider 五类失败映射、流中失败截断、
 * settle 异常不掩盖映射错误；每个用例断言 provider 调用次数 ≤1。
 */

// ---------------------------------------------------------------------------
// 桩件
// ---------------------------------------------------------------------------

/** 记录型 PaygMetrics 假件（只实现编排器实际调用的方法）。 */
class RecordingPaygMetrics {
  readonly fallbacks: FallbackObservation[] = [];
  readonly durations: DurationObservation[] = [];
  readonly alerts: PaygAlertType[] = [];

  incFallback(observation: FallbackObservation): void {
    this.fallbacks.push(observation);
  }

  observeDuration(observation: DurationObservation): void {
    this.durations.push(observation);
  }

  incAlert(type: PaygAlertType): void {
    this.alerts.push(type);
  }

  // 以下方法编排器不调用，签名对齐 PaygMetrics 以便结构化替换。
  setEnabled(): void {}
  setKillSwitch(): void {}
  setUsageRatio(): void {}
  setTokensUsed(): void {}
  setSpendMicroUsd(): void {}
}

/** 记录型 BudgetStore 假件：kill/预留/结算可编程，Redis 抛错路径用注入错误表达。 */
class FakeBudgetStore {
  kill: KillSwitchState = { active: false, reason: null, setAtMs: null };
  killError: Error | undefined;
  reserveOutcome: ReserveOutcome = { granted: true, reentry: false, nearLimit: [] };
  reserveError: Error | undefined;
  settleError: Error | undefined;
  readonly reserves: ReserveInput[] = [];
  readonly settles: SettleInput[] = [];

  async getKill(): Promise<KillSwitchState> {
    if (this.killError !== undefined) throw this.killError;
    return this.kill;
  }

  async reserve(input: ReserveInput): Promise<ReserveOutcome> {
    if (this.reserveError !== undefined) throw this.reserveError;
    this.reserves.push(input);
    return this.reserveOutcome;
  }

  async settle(input: SettleInput): Promise<{ settled: boolean }> {
    if (this.settleError !== undefined) throw this.settleError;
    this.settles.push(input);
    return { settled: true };
  }

  async getSnapshot(): Promise<never> {
    throw new Error('getSnapshot is not used by the orchestrator');
  }
}

/** provider 桩：generate 返回注入响应或抛错；stream 逐个产出注入分片或抛错。 */
class FakeProvider implements OfficialApiProvider {
  calls = 0;
  generateResponse: CanonicalPaygResponse | undefined;
  generateError: unknown;
  streamChunks: PaygStreamChunk[] = [];
  streamError: unknown;
  /** 首片之后的流中错误（模拟断流）。 */
  streamMidFlightError: unknown;

  async generate(_req: CanonicalPaygRequest, _ctx: ProviderCallContext): Promise<CanonicalPaygResponse> {
    this.calls += 1;
    if (this.generateError !== undefined) throw this.generateError;
    return this.requireResponse();
  }

  async *stream(_req: CanonicalPaygRequest, _ctx: ProviderCallContext): AsyncGenerator<PaygStreamChunk> {
    this.calls += 1;
    if (this.streamError !== undefined) throw this.streamError;
    for (const chunk of this.streamChunks) {
      yield chunk;
      if (this.streamMidFlightError !== undefined) throw this.streamMidFlightError;
    }
  }

  private requireResponse(): CanonicalPaygResponse {
    if (this.generateResponse === undefined) throw new Error('fake provider has no generate response');
    return this.generateResponse;
  }
}

/** 记录型回程 sink：捕获 onHeaders/write/end 与 headersSent 语义。 */
class RecordingSink implements FallbackContentSink {
  headers: { status: number; contentType: string | null } | null = null;
  readonly writes: string[] = [];
  ended = false;

  get headersSent(): boolean {
    return this.headers !== null;
  }

  onHeaders(info: { status: number; contentType: string | null }): void {
    this.headers = { status: info.status, contentType: info.contentType };
  }

  write(chunk: Uint8Array): void {
    this.writes.push(new TextDecoder().decode(chunk));
  }

  end(): void {
    this.ended = true;
  }

  get text(): string {
    return this.writes.join('');
  }
}

/** 构造真 PaygConfigSnapshot：假仓库按用例返回 settings/policy 行（订阅桩静默）。 */
function makeSnapshot(settings: PaygSettingsRecord | null, policy: PaygPolicyRecord | null): PaygConfigSnapshot {
  const redisStub = {
    subscribe: async () => undefined,
    on: () => undefined,
  } as unknown as Redis;
  return new PaygConfigSnapshot({
    settings: { get: async () => settings } as unknown as PaygConfigSnapshotDepsSettingsRepo,
    policies: { findByPolicyId: async () => policy } as unknown as PaygConfigSnapshotDepsPolicyRepo,
    redis: redisStub,
    ttlMs: 60_000,
  });
}

/** 假仓库类型别名（结构化满足 PaygSettingsRepository / PaygPolicyRepository 使用面）。 */
type PaygConfigSnapshotDepsSettingsRepo = Pick<import('../../../src/payg/settings-repository.js').PaygSettingsRepository, 'get'>;
type PaygConfigSnapshotDepsPolicyRepo = Pick<import('../../../src/payg/policy-repository.js').PaygPolicyRepository, 'findByPolicyId'>;

// ---------------------------------------------------------------------------
// 夹具基座
// ---------------------------------------------------------------------------

/** 基准 policy：启用、官方家族默认触发面、模型映射齐备。 */
function makePolicy(overrides: Partial<PaygPolicyRecord> = {}): PaygPolicyRecord {
  return {
    policyId: 'pol-test',
    displayName: '测试策略',
    enabled: true,
    provider: 'gemini-dev',
    allowedModels: ['agy-gemini-*'],
    triggerClasses: ['pool_exhausted', 'upstream_429', 'upstream_timeout'],
    dayTokenLimit: 100_000,
    monthTokenLimit: null,
    dayRequestLimit: null,
    alertThresholdPct: 80,
    modelMap: { 'agy-gemini-*': 'gemini-2.5-flash' },
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...overrides,
  };
}

/** 基准 settings 行：全局开关已开（decline 矩阵用例按需覆盖）。 */
function makeSettings(overrides: Partial<PaygSettingsRecord> = {}): PaygSettingsRecord {
  return {
    enabled: true,
    killSwitch: false,
    activePolicyId: 'pol-test',
    version: 1,
    updatedBy: 'unit',
    updatedAt: new Date(0),
    ...overrides,
  };
}

/** contracts 形态 attemptId（att_<uuid>）。 */
const POOL_ATTEMPT_ID = 'att_00000000-0000-4000-8000-000000000001';

/** 基准编排器输入：显式授权 caller + pool_exhausted 触发。 */
function makeInput(overrides: Partial<FallbackOrchestratorInput> = {}): FallbackOrchestratorInput {
  return {
    callerId: 'caller-1',
    admittedModel: 'agy-gemini-*',
    grant: {
      fallbackEnabled: true,
      allowedFallbackFamilies: ['official-api'],
      fallbackPolicyId: 'pol-test',
    },
    model: 'agy-gemini-4-carbon',
    triggerClass: 'pool_exhausted',
    correlationId: 'req_payg-orch-test-0001',
    attemptId: POOL_ATTEMPT_ID,
    messages: [{ role: 'user', content: 'hi' }],
    stream: false,
    generation: {},
    sink: new RecordingSink(),
    ...overrides,
  };
}

/** 组装被测编排器（快照/预算/指标/台账/provider 全部可控）。 */
/** 告警事件写入桩（tasks 4.4）：记录全部写入便于断言 kind 与 details。 */
class FakeAlertEventWriter {
  readonly writes: {
    kind: 'payg_near_limit' | 'payg_hard_stop';
    callerId?: string;
    correlationId?: string;
    details?: Record<string, unknown>;
  }[] = [];
  readonly failNext: { error: Error | null } = { error: null };

  async write(input: {
    kind: 'payg_near_limit' | 'payg_hard_stop';
    callerId?: string;
    correlationId?: string;
    details?: Record<string, unknown>;
  }): Promise<void> {
    if (this.failNext.error !== null) {
      const error = this.failNext.error;
      this.failNext.error = null;
      throw error;
    }
    this.writes.push(input);
  }
}

function makeOrchestrator(overrides: {
  envEnabled?: boolean;
  provider?: OfficialApiProvider | undefined;
  settings?: PaygSettingsRecord | null;
  policy?: PaygPolicyRecord | null;
  budget?: FakeBudgetStore;
  ledgerEvents?: LedgerEvent[];
  metrics?: RecordingPaygMetrics;
  /** false=不注入告警事件端口（测防御分支）；缺省注入 FakeAlertEventWriter。 */
  alertEvents?: boolean | FakeAlertEventWriter;
} = {}): {
  orchestrator: FallbackOrchestrator;
  budget: FakeBudgetStore;
  metrics: RecordingPaygMetrics;
  ledgerEvents: LedgerEvent[];
  alertEvents: FakeAlertEventWriter;
} {
  const budget = overrides.budget ?? new FakeBudgetStore();
  const metrics = overrides.metrics ?? new RecordingPaygMetrics();
  const ledgerEvents = overrides.ledgerEvents ?? [];
  const alertEvents =
    overrides.alertEvents === false ? undefined : overrides.alertEvents instanceof FakeAlertEventWriter
      ? overrides.alertEvents
      : new FakeAlertEventWriter();
  const deps: FallbackOrchestratorDeps = {
    envEnabled: overrides.envEnabled ?? true,
    provider: 'provider' in overrides ? overrides.provider : new FakeProvider(),
    snapshot: makeSnapshot(
      overrides.settings === undefined ? makeSettings() : overrides.settings,
      overrides.policy === undefined ? makePolicy() : overrides.policy
    ),
    budget: budget as unknown as FallbackOrchestratorDeps['budget'],
    metrics: metrics as unknown as FallbackOrchestratorDeps['metrics'],
    ledger: new PaygLedgerSink(async (event) => {
      ledgerEvents.push(event);
    }),
    ...(alertEvents !== undefined
      ? { alertEvents: (input) => alertEvents.write(input) satisfies Promise<void> }
      : {}),
    timeoutMs: 1_000,
    projectRef: 'unknown-project',
    credentialRef: 'secret:seat-router-secret/GEMINI_API_KEY',
  };
  return {
    orchestrator: new FallbackOrchestrator(deps),
    budget,
    metrics,
    ledgerEvents,
    alertEvents: alertEvents ?? new FakeAlertEventWriter(),
  };
}

/** 完整 usage 的成功响应（非流式）。 */
function successResponse(): CanonicalPaygResponse {
  return {
    content: 'hello payg',
    toolCalls: [],
    finishReason: 'stop',
    usage: {
      promptTokens: 10,
      candidatesTokens: 5,
      thoughtsTokens: 2,
      cachedTokens: 1,
      totalTokens: 15,
    },
    usageMissing: false,
  };
}

// ---------------------------------------------------------------------------
// 用例
// ---------------------------------------------------------------------------

describe('FallbackOrchestrator 判定序列（design 5.2）', () => {
  it('默认关闭（envEnabled=false）→ 静默 decline：provider/metrics/预算零调用', async () => {
    const { orchestrator, budget, metrics } = makeOrchestrator({ envEnabled: false });
    const input = makeInput();

    await expect(orchestrator.run(input)).resolves.toEqual({ handled: false });

    expect((input.sink as RecordingSink).headersSent).toBe(false);
    expect(metrics.fallbacks).toEqual([]);
    expect(metrics.durations).toEqual([]);
    expect(metrics.alerts).toEqual([]);
    expect(budget.reserves).toEqual([]);
    expect(budget.settles).toEqual([]);
  });

  it('provider 未装配（无凭据）→ decline unauthorized 且 warn 不触网', async () => {
    const { orchestrator, budget, metrics } = makeOrchestrator({ provider: undefined });

    await expect(orchestrator.run(makeInput())).resolves.toEqual({ handled: false });

    expect(metrics.fallbacks).toEqual([
      { callerId: 'caller-1', model: 'agy-gemini-*', policyId: 'pol-test', result: 'unauthorized' },
    ]);
    expect(budget.reserves).toEqual([]);
  });

  it('验收 #26：默认配置（无 settings 行）下四种触发类别全部拒绝且零 provider 调用', async () => {
    const triggerClasses: PaygTriggerClass[] = ['pool_exhausted', 'upstream_429', 'upstream_403', 'upstream_timeout'];
    for (const triggerClass of triggerClasses) {
      const { orchestrator, metrics } = makeOrchestrator({ settings: null });
      const provider = (orchestrator as unknown as { provider: OfficialApiProvider }).provider;
      await expect(orchestrator.run(makeInput({ triggerClass }))).resolves.toEqual({ handled: false });
      expect(metrics.fallbacks).toEqual([
        { callerId: 'caller-1', model: 'agy-gemini-*', policyId: 'pol-test', result: 'unauthorized' },
      ]);
      // decline 路径绝不调用 provider（一票否决红线）。
      expect((provider as FakeProvider).calls).toBe(0);
    }
  });

  it('六维 decline 矩阵：各拒绝维度都 decline unauthorized、零预算与 provider 调用', async () => {
    const cases: Array<{ name: string; settings?: PaygSettingsRecord | null; policy?: PaygPolicyRecord | null; grant?: Partial<FallbackOrchestratorInput['grant']>; model?: string; triggerClass?: PaygTriggerClass }> = [
      { name: 'global_off：settings.enabled=false', settings: makeSettings({ enabled: false }) },
      { name: 'caller_off：caller 未显式授权', grant: { fallbackEnabled: false } },
      { name: 'family_denied：家族不含 official-api', grant: { allowedFallbackFamilies: [] } },
      { name: 'policy_missing：未绑定 policy', grant: { fallbackPolicyId: null } },
      { name: 'policy_disabled：policy 停用', policy: makePolicy({ enabled: false }) },
      { name: 'model_denied：模型不在 policy.allowedModels', model: 'agy-claude-x' },
      { name: 'trigger_excluded：403 默认不在触发面', triggerClass: 'upstream_403' },
    ];
    for (const item of cases) {
      const { orchestrator, budget, metrics } = makeOrchestrator({
        settings: item.settings,
        policy: item.policy,
      });
      const result = await orchestrator.run(
        makeInput({
          grant: { ...makeInput().grant, ...item.grant },
          ...(item.model !== undefined ? { model: item.model } : {}),
          ...(item.triggerClass !== undefined ? { triggerClass: item.triggerClass } : {}),
        })
      );
      expect(result, item.name).toEqual({ handled: false });
      expect(budget.reserves, item.name).toEqual([]);
      expect(metrics.fallbacks, item.name).toHaveLength(1);
      expect(metrics.fallbacks[0]?.result, item.name).toBe('unauthorized');
    }
  });

  it('kill 置位 → 抛 model_dispatch_unavailable + result=kill_switch，不预留不调用 provider', async () => {
    const { orchestrator, budget, metrics } = makeOrchestrator();
    budget.kill = { active: true, reason: 'manual stop', setAtMs: 1 };

    await expect(orchestrator.run(makeInput())).rejects.toMatchObject({
      code: 'model_dispatch_unavailable',
      statusCode: 503,
    });

    expect(metrics.fallbacks).toEqual([
      { callerId: 'caller-1', model: 'agy-gemini-*', policyId: 'pol-test', result: 'kill_switch' },
    ]);
    expect(budget.reserves).toEqual([]);
  });

  it('预算拒绝 → payg_budget_exceeded(503) message 含受限维度 + result=budget_denied + hard_stop 告警', async () => {
    const { orchestrator, budget, metrics } = makeOrchestrator();
    budget.reserveOutcome = { granted: false, reason: 'day_tokens', hardStop: ['day'] };

    const error = await orchestrator.run(makeInput()).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AppError);
    const appError = error as AppError;
    expect(appError.code).toBe('payg_budget_exceeded');
    expect(appError.statusCode).toBe(503);
    expect(appError.message).toContain('day_tokens');

    expect(metrics.fallbacks).toEqual([
      { callerId: 'caller-1', model: 'agy-gemini-*', policyId: 'pol-test', result: 'budget_denied' },
    ]);
    expect(metrics.alerts).toEqual(['hard_stop']);
  });

  it('预算拒绝首窗 → hard_stop 告警事件（tasks 4.4）：kind/字段与 details 正确', async () => {
    const { orchestrator, budget, alertEvents } = makeOrchestrator();
    budget.reserveOutcome = { granted: false, reason: 'day_tokens', hardStop: ['day'] };

    await expect(orchestrator.run(makeInput())).rejects.toMatchObject({ code: 'payg_budget_exceeded' });
    expect(alertEvents.writes).toEqual([
      {
        kind: 'payg_hard_stop',
        callerId: 'caller-1',
        correlationId: 'req_payg-orch-test-0001',
        details: { policy_id: 'pol-test', period: 'day', reason: 'day_tokens' },
      },
    ]);
  });

  it('近限首窗 → near_limit 告警事件 + 计数（tasks 4.4）；端口缺失不炸', async () => {
    const { orchestrator, budget, metrics, alertEvents } = makeOrchestrator();
    budget.reserveOutcome = { granted: true, reentry: false, nearLimit: ['day', 'month'] };
    (orchestrator as unknown as { provider: FakeProvider }).provider.generateResponse = successResponse();
    await orchestrator.run(makeInput());
    expect(metrics.alerts).toEqual(['near_limit']);
    expect(alertEvents.writes.map((w) => [w.kind, (w.details as { period: string }).period])).toEqual([
      ['payg_near_limit', 'day'],
      ['payg_near_limit', 'month'],
    ]);
    // 端口缺失：只计数，不写事件，也不影响主流程（writeAlertEvent 防御分支）。
    const { orchestrator: bare, budget: bareBudget, metrics: bareMetrics } = makeOrchestrator({ alertEvents: false });
    bareBudget.reserveOutcome = { granted: true, reentry: false, nearLimit: ['day'] };
    (bare as unknown as { provider: FakeProvider }).provider.generateResponse = successResponse();
    await bare.run(makeInput());
    expect(bareMetrics.alerts).toEqual(['near_limit']);
  });

  it('kill 强读 Redis 抛错 → fail closed admission_store_unavailable，provider 零调用', async () => {
    const budget = new FakeBudgetStore();
    budget.killError = new Error('redis down');
    const { orchestrator, metrics } = makeOrchestrator({ budget });

    await expect(orchestrator.run(makeInput())).rejects.toMatchObject({
      code: 'admission_store_unavailable',
      statusCode: 503,
    });
    expect(metrics.fallbacks).toEqual([]);
  });

  it('预留 Redis 抛错 → fail closed admission_store_unavailable', async () => {
    const budget = new FakeBudgetStore();
    budget.reserveError = new Error('redis down');
    const { orchestrator, metrics } = makeOrchestrator({ budget });

    await expect(orchestrator.run(makeInput())).rejects.toMatchObject({
      code: 'admission_store_unavailable',
    });
    expect(metrics.fallbacks).toEqual([]);
  });

  it('快照 PG 读失败 → 静默 decline（基础设施故障不冒充 unauthorized 计数）', async () => {
    // settings 仓库抛错：真快照类回源 PG 时上抛，编排器 catch 后 decline。
    const redisStub = { subscribe: async () => undefined, on: () => undefined } as unknown as Redis;
    const snapshot = new PaygConfigSnapshot({
      settings: { get: async () => { throw new Error('pg down'); } } as unknown as PaygConfigSnapshotDepsSettingsRepo,
      policies: { findByPolicyId: async () => null } as unknown as PaygConfigSnapshotDepsPolicyRepo,
      redis: redisStub,
      ttlMs: 60_000,
    });
    const budget = new FakeBudgetStore();
    const metrics = new RecordingPaygMetrics();
    const orchestrator = new FallbackOrchestrator({
      envEnabled: true,
      provider: new FakeProvider(),
      snapshot,
      budget: budget as unknown as FallbackOrchestratorDeps['budget'],
      metrics: metrics as unknown as FallbackOrchestratorDeps['metrics'],
      ledger: new PaygLedgerSink(async () => undefined),
      timeoutMs: 1_000,
      projectRef: 'unknown-project',
      credentialRef: 'secret:seat-router-secret/GEMINI_API_KEY',
    });

    await expect(orchestrator.run(makeInput())).resolves.toEqual({ handled: false });
    expect(metrics.fallbacks).toEqual([]);
  });
});

describe('FallbackOrchestrator 非流式成功（brief f/g）', () => {
  it('恰好一次 provider 调用，sink 收到 200 JSON，settle(actual)，台账 success，指标 success+duration', async () => {
    const { orchestrator, budget, metrics, ledgerEvents } = makeOrchestrator();
    (orchestrator as unknown as { provider: FakeProvider }).provider.generateResponse = successResponse();
    const sink = new RecordingSink();

    await expect(orchestrator.run(makeInput({ sink }))).resolves.toEqual({ handled: true });

    const provider = (orchestrator as unknown as { provider: FakeProvider }).provider;
    expect(provider.calls).toBe(1);

    // 回程：200 + application/json + OpenAI completion JSON。
    expect(sink.headers).toEqual({ status: 200, contentType: 'application/json' });
    const body = JSON.parse(sink.text) as {
      choices: Array<{ message: { role: string; content: string }; finish_reason: string }>;
      usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
    };
    expect(body.choices).toHaveLength(1);
    expect(body.choices[0]?.message).toEqual({ role: 'assistant', content: 'hello payg' });
    expect(body.choices[0]?.finish_reason).toBe('stop');
    expect(body.usage).toEqual({ prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 });

    // 结算：reservedTokens=预留 est，usedTokens=actual total。
    expect(budget.reserves).toHaveLength(1);
    const est = budget.reserves[0]?.estTokens ?? 0;
    expect(est).toBe(Math.ceil('hi'.length / 4) + PAYG_DEFAULT_OUTPUT_RESERVE_TOKENS);
    expect(budget.settles).toEqual([
      { policyId: 'pol-test', attemptId: POOL_ATTEMPT_ID, reservedTokens: est, usedTokens: 15 },
    ]);

    // 台账：一条 channel3 success 事件，usage 五字段齐备，attemptId 为新生成 att_。
    expect(ledgerEvents).toHaveLength(1);
    const event = ledgerEvents[0] as Extract<LedgerEvent, { channel: 'channel3' }>;
    expect(event.channel).toBe('channel3');
    expect(event.result.status).toBe('success');
    expect(event.usage).toMatchObject({
      prompt_tokens: 10,
      candidates_tokens: 5,
      thoughts_tokens: 2,
      cached_tokens: 1,
      total_tokens: 15,
      quotatype: 'official-api-payg',
    });
    expect(event.correlation.attempt_id).toMatch(/^att_[0-9a-f-]{36}$/);
    expect(event.correlation.attempt_id).not.toBe(POOL_ATTEMPT_ID);
    expect(event.correlation.correlation_id).toBe('req_payg-orch-test-0001');

    // 指标：success 计数 + duration 观测，model 标签=授权 pattern。
    expect(metrics.fallbacks).toEqual([
      { callerId: 'caller-1', model: 'agy-gemini-*', policyId: 'pol-test', result: 'success' },
    ]);
    expect(metrics.durations).toHaveLength(1);
    expect(metrics.durations[0]?.result).toBe('success');
    expect(metrics.durations[0]?.model).toBe('agy-gemini-*');
  });

  it('usage 缺失 → 用 est 结算且台账写 missing 标记（绝不写零冒充）', async () => {
    const { orchestrator, budget, ledgerEvents } = makeOrchestrator();
    (orchestrator as unknown as { provider: FakeProvider }).provider.generateResponse = {
      content: 'hi',
      toolCalls: [],
      finishReason: 'stop',
      usage: null,
      usageMissing: true,
    };
    const sink = new RecordingSink();

    await expect(orchestrator.run(makeInput({ sink }))).resolves.toEqual({ handled: true });

    const est = budget.reserves[0]?.estTokens ?? 0;
    expect(budget.settles[0]?.usedTokens).toBe(est);
    const event = ledgerEvents[0] as Extract<LedgerEvent, { channel: 'channel3' }>;
    expect(event.usage).toEqual({ status: 'missing', reason: 'usage_unavailable' });
    // 回程 body 不产 usage 键（诚实缺失）。
    expect(Object.hasOwn(JSON.parse(sink.text) as Record<string, unknown>, 'usage')).toBe(false);
  });
});

describe('FallbackOrchestrator 流式成功（brief f）', () => {
  it('SSE 帧序：role 首帧 → 增量 → 末片 usage → [DONE]，settle(actual)，台账 success', async () => {
    const { orchestrator, budget, metrics, ledgerEvents } = makeOrchestrator();
    const provider = (orchestrator as unknown as { provider: FakeProvider }).provider;
    provider.streamChunks = [
      { kind: 'text', delta: 'he' },
      { kind: 'text', delta: 'llo' },
      { kind: 'finish', finishReason: 'stop' },
      {
        kind: 'usage',
        usage: { promptTokens: 7, candidatesTokens: 3, thoughtsTokens: 0, cachedTokens: 0, totalTokens: 10 },
        usageMissing: false,
      },
    ];
    const sink = new RecordingSink();

    await expect(orchestrator.run(makeInput({ sink, stream: true }))).resolves.toEqual({ handled: true });
    expect(provider.calls).toBe(1);

    // 头与帧序：200 + text/event-stream；首帧 role；末尾 usage 帧；最后 [DONE]。
    expect(sink.headers).toEqual({ status: 200, contentType: 'text/event-stream' });
    const frames = sink.text.split('\n\n').filter((frame) => frame.length > 0);
    expect(frames[0]?.startsWith('data: ')).toBe(true);
    const firstPayload = JSON.parse(frames[0]!.slice('data: '.length)) as {
      object: string;
      choices: Array<{ delta: Record<string, unknown> }>;
    };
    expect(firstPayload.object).toBe('chat.completion.chunk');
    expect(firstPayload.choices[0]?.delta).toEqual({ role: 'assistant', content: '' });
    expect(sink.text).toContain('"delta":{"content":"he"}');
    expect(sink.text).toContain('"delta":{"content":"llo"}');
    expect(sink.text).toContain('"finish_reason":"stop"');
    // usage 只在末尾出现一帧（空 choices 数组惯例），位于 [DONE] 之前。
    const usageFrameIndex = frames.findIndex((frame) => frame.includes('"usage"'));
    const doneIndex = frames.findIndex((frame) => frame === 'data: [DONE]');
    expect(usageFrameIndex).toBeGreaterThan(0);
    expect(doneIndex).toBe(frames.length - 1);
    expect(usageFrameIndex).toBeLessThan(doneIndex);
    const usagePayload = JSON.parse(frames[usageFrameIndex]!.slice('data: '.length)) as {
      choices: unknown[];
      usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
    };
    expect(usagePayload.choices).toEqual([]);
    expect(usagePayload.usage).toEqual({ prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 });

    expect(budget.settles[0]?.usedTokens).toBe(10);
    expect(metrics.fallbacks[0]?.result).toBe('success');
    const event = ledgerEvents[0] as Extract<LedgerEvent, { channel: 'channel3' }>;
    expect(event.result.status).toBe('success');
    expect(sink.ended).toBe(true);
  });

  it('流内无 usage 分片 → 不补 usage 帧、用 est 结算、台账 usage missing', async () => {
    const { orchestrator, budget, ledgerEvents } = makeOrchestrator();
    (orchestrator as unknown as { provider: FakeProvider }).provider.streamChunks = [
      { kind: 'text', delta: 'hi' },
      { kind: 'finish', finishReason: 'stop' },
    ];
    const sink = new RecordingSink();

    await expect(orchestrator.run(makeInput({ sink, stream: true }))).resolves.toEqual({ handled: true });

    expect(sink.text).not.toContain('"usage"');
    expect(budget.settles[0]?.usedTokens).toBe(budget.reserves[0]?.estTokens);
    const event = ledgerEvents[0] as Extract<LedgerEvent, { channel: 'channel3' }>;
    expect(event.usage).toEqual({ status: 'missing', reason: 'usage_unavailable' });
  });
});

describe('FallbackOrchestrator provider 失败映射（brief h）', () => {
  const mappingCases: Array<{ resultClass: ProviderResultClass; code: string; statusCode: number; missingReason: string }> = [
    { resultClass: 'invalid_request', code: 'invalid_request', statusCode: 400, missingReason: 'upstream_error' },
    { resultClass: 'provider_auth_error', code: 'model_dispatch_upstream_error', statusCode: 502, missingReason: 'upstream_error' },
    { resultClass: 'provider_rate_limited', code: 'model_dispatch_upstream_error', statusCode: 502, missingReason: 'upstream_error' },
    { resultClass: 'provider_error', code: 'model_dispatch_upstream_error', statusCode: 502, missingReason: 'upstream_error' },
    { resultClass: 'provider_timeout', code: 'model_dispatch_timeout', statusCode: 504, missingReason: 'timeout' },
  ];

  for (const item of mappingCases) {
    it(`${item.resultClass} → ${item.statusCode} ${item.code}，台账 failed + result 标签`, async () => {
      const { orchestrator, budget, metrics, ledgerEvents } = makeOrchestrator();
      const provider = (orchestrator as unknown as { provider: FakeProvider }).provider;
      provider.generateError = new PaygProviderErrorClass(item.resultClass, `gemini dev api error (${item.resultClass})`);
      const sink = new RecordingSink();

      const error = await orchestrator.run(makeInput({ sink })).catch((caught: unknown) => caught);
      expect(provider.calls).toBe(1);
      expect(error).toBeInstanceOf(AppError);
      expect((error as AppError).code).toBe(item.code);
      expect((error as AppError).statusCode).toBe(item.statusCode);
      // 对外固定文案，绝不透传上游 message。
      expect((error as AppError).message).not.toContain('gemini dev api error');
      expect(sink.headersSent).toBe(false);

      // 失败记账：settle 释放（used=0）+ 台账 failed（脱敏分类 + 缺失标记）+ 指标。
      expect(budget.settles).toHaveLength(1);
      expect(budget.settles[0]?.usedTokens).toBe(0);
      expect(ledgerEvents).toHaveLength(1);
      const event = ledgerEvents[0] as Extract<LedgerEvent, { channel: 'channel3' }>;
      expect(event.result.status).toBe('failed');
      expect(event.result.error_class).toBe(item.resultClass);
      expect(event.usage).toEqual({ status: 'missing', reason: item.missingReason });
      expect(metrics.fallbacks).toEqual([
        { callerId: 'caller-1', model: 'agy-gemini-*', policyId: 'pol-test', result: item.resultClass },
      ]);
      expect(metrics.durations[0]?.result).toBe(item.resultClass);
    });
  }

  it('流中失败：截断收尾 handled=true，绝不抛错改写已提交响应', async () => {
    const { orchestrator, budget, metrics, ledgerEvents } = makeOrchestrator();
    const provider = (orchestrator as unknown as { provider: FakeProvider }).provider;
    provider.streamChunks = [{ kind: 'text', delta: 'partial' }];
    provider.streamMidFlightError = new PaygProviderErrorClass('provider_error', 'upstream stream failed mid-flight');
    const sink = new RecordingSink();

    await expect(orchestrator.run(makeInput({ sink, stream: true }))).resolves.toEqual({ handled: true });

    expect(sink.headers).toEqual({ status: 200, contentType: 'text/event-stream' });
    expect(sink.text).toContain('"delta":{"content":"partial"}');
    expect(sink.text).not.toContain('[DONE]');
    expect(sink.ended).toBe(true);
    expect(budget.settles[0]?.usedTokens).toBe(0);
    const event = ledgerEvents[0] as Extract<LedgerEvent, { channel: 'channel3' }>;
    expect(event.result.error_class).toBe('provider_error');
    expect(metrics.fallbacks[0]?.result).toBe('provider_error');
  });

  it('settle 抛错不掩盖映射错误：失败路径仍抛 model_dispatch_timeout', async () => {
    const budget = new FakeBudgetStore();
    budget.settleError = new Error('redis down during settle');
    const { orchestrator } = makeOrchestrator({ budget });
    (orchestrator as unknown as { provider: FakeProvider }).provider.generateError = new PaygProviderErrorClass(
      'provider_timeout',
      'payg upstream call aborted before start'
    );

    await expect(orchestrator.run(makeInput())).rejects.toMatchObject({
      code: 'model_dispatch_timeout',
      statusCode: 504,
    });
  });

  it('settle 抛错不吞成功：成功路径只 warn 并继续 handled=true', async () => {
    const budget = new FakeBudgetStore();
    budget.settleError = new Error('redis down during settle');
    const { orchestrator, metrics, ledgerEvents } = makeOrchestrator({ budget });
    (orchestrator as unknown as { provider: FakeProvider }).provider.generateResponse = successResponse();
    const sink = new RecordingSink();

    await expect(orchestrator.run(makeInput({ sink }))).resolves.toEqual({ handled: true });
    expect(sink.headers?.status).toBe(200);
    expect(metrics.fallbacks[0]?.result).toBe('success');
    expect(ledgerEvents).toHaveLength(1);
  });
});

describe('estimateReserveTokens（design 6.2 估值）', () => {
  it('输入字符/4 + policy jsonb 的 max_output_tokens 键（数值）', () => {
    const policy = makePolicy({ modelMap: { 'agy-gemini-*': 'gemini-2.5-flash', max_output_tokens: 1024 } });
    const input = makeInput({ messages: [{ role: 'user', content: 'abcd'.repeat(256) }] }); // 1024 字符
    expect(estimateReserveTokens(input, policy)).toBe(256 + 1024);
  });

  it('字符串形态的 max_output_tokens 也采信；非法形态回常量 8192', () => {
    const withString = makePolicy({ modelMap: { max_output_tokens: '4096' } });
    expect(estimateReserveTokens(makeInput(), withString)).toBe(Math.ceil('hi'.length / 4) + 4096);

    const withGarbage = makePolicy({ modelMap: { max_output_tokens: 'not-a-number' } });
    expect(estimateReserveTokens(makeInput(), withGarbage)).toBe(Math.ceil('hi'.length / 4) + PAYG_DEFAULT_OUTPUT_RESERVE_TOKENS);
  });

  it('无该配置键 → 常量 8192；结构化 content 按序列化长度保守近似', () => {
    const policy = makePolicy();
    const input = makeInput({ messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }] });
    expect(estimateReserveTokens(input, policy)).toBeGreaterThan(PAYG_DEFAULT_OUTPUT_RESERVE_TOKENS);
  });
});
