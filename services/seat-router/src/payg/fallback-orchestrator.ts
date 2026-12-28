import { AppError } from '../errors.js';
import {
  evaluateFallbackGrant,
  type PaygTriggerClass,
} from './grant-evaluation.js';
import { PaygConfigSnapshot } from './config-snapshot.js';
import { PaygLedgerSink, type PaygUsageInput } from './payg-ledger-sink.js';
import { PaygMetrics } from './payg-metrics.js';
import type { BudgetStore } from './budget-store.js';
import type { PaygPolicyRecord } from './policy-repository.js';
import type {
  CanonicalPaygGenerationParams,
  CanonicalPaygRequest,
  CanonicalPaygResponse,
  CanonicalPaygUsage,
  OfficialApiProvider,
  PaygStreamChunk,
  ProviderCallContext,
  ProviderResultClass,
} from './provider-types.js';
import { PaygProviderError as PaygProviderErrorClass } from './provider-types.js';
import { generateAttemptId } from '@jupiter/ledger-client';

/**
 * PAYG 兜底编排器（add-payg-fallback-guard tasks 3.5，design 5.2 时序逐条落地）。
 *
 * 职责：chat 派发失败终态后，按「配置快照 → 三重授权 → kill 强读 → 预算预留 →
 * provider 恰好一次调用 → 翻译回程 → 结算 → 台账 → 指标」的固定序列执行一次受控
 * 付费兜底。复用波次 1 已合入的全部模块（grant-evaluation / budget-store /
 * payg-metrics / payg-ledger-sink / request+response-translate / provider 端口），
 * 本文件只做编排，绝不重复实现其中任何一段。
 *
 * handled 语义（tasks 3.5）：返回 {handled:true} 表示响应已由 sink 写出（成功回程或
 * 流中截断），调用方直接收尾；返回 {handled:false} 表示拒绝兜底（declined），调用方
 * 继续原有错误映射，逐字不变。抛 AppError（kill/预算/Redis 故障）表示「本次响应由
 * 编排器决定」：统一错误处理器按 code 渲染 503/502/504/400。
 *
 * 判定序列（design 5.2 与 brief 逐条对应）：
 * a. envEnabled=false → 静默 decline（装配层已保证不装编排器，此处防御性再查，
 *    连指标都不加——保持「装配层不装 = 零开销」的默认零付费红线）。
 * b. 快照 settings + evaluateFallbackGrant → 不授权 decline：debug 日志（记 reason，
 *    不记模型串正文）+ incFallback{result:'unauthorized', policyId=绑定 policy 或 'none'}。
 *    快照 PG 读失败 → warn + 静默 decline（基础设施故障不冒充 unauthorized 计数，
 *    也不把响应改写成 503——原失败终态对客户端更诚实）。
 * c. provider undefined（无凭据未装配，tasks 2.7 fail-closed 分支）→ warn
 *    'payg provider not configured' + decline unauthorized。
 * d. budget.getKill() 每请求强读（design 6.4，不走快照）：Redis 抛错 → fail closed
 *    抛 admission_store_unavailable（503 + Retry-After，与准入同码）；kill 置位 →
 *    incFallback{result:'kill_switch'} + 抛 model_dispatch_unavailable（评审 P2-3
 *    定案：kill 拒绝复用 503 model_dispatch_unavailable，不新增错误码）。
 * e. 预算预留（design 6.2，幂等键=原池 attemptId）：denied → incFallback
 *    {result:'budget_denied'} + incAlert{type:'hard_stop'} + 抛 payg_budget_exceeded
 *    （message 指明受限维度 day_tokens/month_tokens/requests）；Redis 抛错同 d。
 * f. provider 调用恰好一次：request-translate 构建 Gemini body（modelMap=policy 映射），
 *    stream ? provider.stream : provider.generate；无内置重试（provider 端口红线）。
 * g. 成功：usage 五字段结算（缺失用估值并在台账写 missing 标记，绝不写零冒充）→
 *    budget.settle → 台账 success（attemptId 新生成 att_<uuid>，contracts 不允许
 *    -payg 后缀，靠 correlation_id 串联原池事件，design 5.3）→ incFallback success
 *    + observeDuration。
 * h. provider 失败（PaygProviderError）：settle 释放（used=0）→ 台账 failed
 *    （error_class=脱敏分类）→ incFallback{result=<分类>} + observeDuration →
 *    映射 AppError：invalid_request→400 invalid_request；auth/rate/error→502
 *    model_dispatch_upstream_error；timeout→504 model_dispatch_timeout。对外文案
 *    一律固定，绝不透传上游 message（细节只进日志，redact 管道脱敏）。
 *    流式首片之后失败：响应头已发出，只能截断（sink.end + handled:true），绝不抛
 *    错让错误处理器改写已提交的响应（design 5.1「headersSent 后不触发/只截断」）。
 * i. settle/ledger 自身异常不掩盖已发生的事实：成功路径 settle/ledger 失败只 warn
 *    并继续（响应已发出）；失败路径先完成记账清理再抛映射错误。
 *
 * 幂等与单次（design 5.3）：本函数无循环重试、无跨 key/project failover；run 在一个
 * chat handler 调用内至多被 await 一次（调用方局部布尔保证）；reserve/settle 的幂等由
 * BudgetStore 的预留键机制（波次 1）承担。
 *
 * Secret 红线（design 8.1）：apiKey 只存在于 provider 内部；本类只持有
 * credentialRef（Secret 键引用名）与 projectRef（非数字项目 ID 占位）用于台账出处，
 * 绝不接触、绝不记录凭据真值。
 */

/** caller 兜底授权三字段（chat-dispatch 从准入 caller 记录防御读取后传入）。 */
export interface FallbackCallerGrant {
  fallbackEnabled: boolean;
  allowedFallbackFamilies: readonly string[];
  fallbackPolicyId: string | null;
}

/** 编排器回程 sink 的结构面（ReplyContentSink 结构性满足；测试注入桩同构）。 */
export interface FallbackContentSink {
  /** 响应头是否已写出（调用方据此决定是否触发编排器；流中截断判定也用它）。 */
  readonly headersSent: boolean;
  onHeaders(info: { status: number; contentType: string | null; upstreamSessionId?: string | null }): void;
  write(chunk: Uint8Array): void;
  end(): void;
}

/** 生成参数白名单（design 5.4 四项）+ tools 原样数组（function 工具才翻译）。 */
export interface FallbackGenerationParams extends CanonicalPaygGenerationParams {
  tools?: readonly unknown[];
}

/** run 的输入（chat-dispatch 触发时组装；类型循环注意：本文件不 import chat-dispatch）。 */
export interface FallbackOrchestratorInput {
  /** 准入 caller ID（指标 caller_id 标签与台账 correlation.caller_id）。 */
  callerId: string;
  /** 授权命中 pattern（指标 model 标签与映射首键）；缺省退 caller 原始 model。 */
  admittedModel?: string;
  /** caller 兜底授权三字段。 */
  grant: FallbackCallerGrant;
  /** 客户端原始模型串（授权判定与映射第二键；绝不进指标标签）。 */
  model: string;
  /** 失败类别（design 5.1 触发分类，chat-dispatch 三处触发点判定）。 */
  triggerClass: PaygTriggerClass;
  /** 入站关联 ID（req_*），台账串联原池失败事件。 */
  correlationId: string;
  /** 原池尝试 att_<uuid>（预算预留/结算幂等键；台账 attempt 另行新生成）。 */
  attemptId: string;
  /** OpenAI chat messages 原样数组（翻译时逐条判别，未支持形态丢弃并记 debug）。 */
  messages: readonly unknown[];
  /** 客户端流式开关。 */
  stream: boolean;
  /** 白名单生成参数 + tools。 */
  generation: FallbackGenerationParams;
  /** 客户端取消信号（provider 调用与超时共用）。 */
  signal?: AbortSignal;
  /** 回程 sink（onHeaders/write/end + headersSent）。 */
  sink: FallbackContentSink;
}

/** run 的返回：handled=true 响应已由 sink 写出；false 调用方继续原错误映射。 */
export type FallbackRunResult = { handled: boolean };

/** 结构化日志最小面（pino Logger 结构性满足；缺省时静默）。 */
export interface FallbackOrchestratorLogger {
  debug(obj: object, msg: string): void;
  warn(obj: object, msg: string): void;
}

/**
 * 预算告警事件写入端口（tasks 4.4）：生产装配为 SchedulingEventRepository.append
 * （复用现有事件仓库，kind=payg_near_limit / payg_hard_stop，任务书「二选一」的
 * 复用项）。去重已由预算脚本 SET NX 完成——本端口只在「本窗口首次」被调用，
 * 每窗口每级别至多一条事件。写入失败绝不打断兜底主流程（调用方只 warn）。
 */
export type PaygAlertEventWriter = (input: {
  kind: 'payg_near_limit' | 'payg_hard_stop';
  callerId?: string;
  correlationId?: string;
  details?: Record<string, unknown>;
}) => Promise<void>;

/** 编排器构造依赖（装配层 payg-assembly.ts 生产组装；测试全桩注入）。 */
export interface FallbackOrchestratorDeps {
  /** 部署期总闸 PAYG_FALLBACK_ENABLED（design 4.1 第 1 条的环境缺省值）。 */
  envEnabled: boolean;
  /** 官方 API provider；无凭据未装配时 undefined（fail-closed「未配置」分支）。 */
  provider: OfficialApiProvider | undefined;
  /** 配置快照（TTL + pub/sub 失效）。 */
  snapshot: PaygConfigSnapshot;
  /** 预算存储（预留/结算/kill 强读/快照）。 */
  budget: Pick<BudgetStore, 'reserve' | 'settle' | 'getKill' | 'getSnapshot'>;
  /** PAYG 指标。 */
  metrics: PaygMetrics;
  /** 台账 sink。 */
  ledger: PaygLedgerSink;
  /**
   * 预算告警事件写入端口（tasks 4.4）；缺省时跳过事件只保留指标（测试桩便利位，
   * 生产装配恒注入）。
   */
  alertEvents?: PaygAlertEventWriter;
  /** provider 调用超时预算（PAYG_UPSTREAM_TIMEOUT_MS）。 */
  timeoutMs: number;
  /** 台账 origin.project_ref（非数字 GCP 项目 ID 占位；真值由部署侧配置）。 */
  projectRef: string;
  /** 台账 origin.credential_ref（Secret 键引用名，绝不含凭据值）。 */
  credentialRef: string;
  /** 结构化日志（脱敏管道由装配层保证）；缺省静默。 */
  logger?: FallbackOrchestratorLogger;
}

/** 单请求输出预留缺省值（design 6.2：policy jsonb 的 max_output_tokens 键，缺省 8192）。 */
export const PAYG_DEFAULT_OUTPUT_RESERVE_TOKENS = 8_192;

/** 输入字符 → token 的保守换算系数（design 6.2：输入字符数/4）。 */
const CHARS_PER_TOKEN = 4;

/** SSE 末尾哨兵帧（OpenAI 流式契约）。 */
const SSE_DONE_FRAME = 'data: [DONE]\n\n';

/**
 * 指标 model 标签取值：优先授权 pattern（design 7.2 标签值纪律），缺省退原始模型串；
 * 两者皆空时用 'unknown' 占位（PaygMetrics 拒绝空标签，防御装配被破坏的现场）。
 */
function pickModelLabel(admittedModel: string | undefined, rawModel: string): string {
  if (admittedModel !== undefined && admittedModel.length > 0) return admittedModel;
  if (rawModel.length > 0) return rawModel;
  return 'unknown';
}

/**
 * 预留估值（design 6.2 误差说明）：输入字符数/4 + 单请求输出预留。
 * 输出预留从 policy.model_map jsonb 的 `max_output_tokens` 键读（实施定案：映射表
 * jsonb 兼作单请求输出预留的配置载体，键名不与模型名冲突）；缺失或形态非法时用
 * 常量 8192。估值只求保守上界（宁紧勿松），真实费用以 usage 结算回补。
 */
export function estimateReserveTokens(input: FallbackOrchestratorInput, policy: PaygPolicyRecord): number {
  let inputChars = 0;
  for (const message of input.messages) {
    if (typeof message === 'string') {
      inputChars += message.length;
      continue;
    }
    if (typeof message === 'object' && message !== null) {
      const content = (message as { content?: unknown }).content;
      if (typeof content === 'string') {
        inputChars += content.length;
        continue;
      }
      // 结构化 content 的保守近似：序列化长度（只算长度不落任何正文）。
      try {
        inputChars += JSON.stringify(content).length;
      } catch {
        inputChars += 0;
      }
    }
  }
  const configuredRaw = Object.prototype.hasOwnProperty.call(policy.modelMap, 'max_output_tokens')
    ? (policy.modelMap as Record<string, unknown>)['max_output_tokens']
    : undefined;
  const configured = typeof configuredRaw === 'number' ? configuredRaw : Number(configuredRaw);
  const outputReserve =
    Number.isInteger(configured) && (configured as number) > 0
      ? (configured as number)
      : PAYG_DEFAULT_OUTPUT_RESERVE_TOKENS;
  return Math.ceil(inputChars / CHARS_PER_TOKEN) + outputReserve;
}

/** 把编排器输入规范化为 provider 端口请求（tools 从 generation 白名单拆出）。 */
function buildCanonicalRequest(
  input: FallbackOrchestratorInput,
  policy: PaygPolicyRecord,
  modelPattern: string
): CanonicalPaygRequest {
  const generation: CanonicalPaygGenerationParams = {};
  if (input.generation.temperature !== undefined) generation.temperature = input.generation.temperature;
  if (input.generation.maxTokens !== undefined) generation.maxTokens = input.generation.maxTokens;
  if (input.generation.topP !== undefined) generation.topP = input.generation.topP;
  if (input.generation.stop !== undefined) generation.stop = input.generation.stop;
  return {
    modelPattern,
    requestedModel: input.model,
    modelMap: policy.modelMap,
    messages: input.messages,
    stream: input.stream,
    generation,
    ...(input.generation.tools !== undefined ? { tools: input.generation.tools } : {}),
  };
}

/** provider 失败分类 → 对外 AppError（brief h 的固定文案映射；绝不透传上游 message）。 */
function mapProviderErrorToAppError(error: PaygProviderErrorClass): AppError {
  if (error.resultClass === 'invalid_request') {
    return new AppError('upstream rejected the fallback request', {
      code: 'invalid_request',
      statusCode: 400,
      cause: error,
    });
  }
  if (error.resultClass === 'provider_timeout') {
    return new AppError('payg upstream timed out', { code: 'model_dispatch_timeout', cause: error });
  }
  return new AppError('payg upstream error', { code: 'model_dispatch_upstream_error', cause: error });
}

/** 台账 usage 缺失 reason：provider 超时/取消归 timeout，其余失败归 upstream_error。 */
function missingReasonForResultClass(resultClass: ProviderResultClass): 'timeout' | 'upstream_error' {
  return resultClass === 'provider_timeout' ? 'timeout' : 'upstream_error';
}

/** usage 五字段是否齐备（齐备才走台账 ok 形态；部分缺失按诚实缺失处理）。 */
function usageComplete(usage: CanonicalPaygUsage): boolean {
  return (
    usage.promptTokens !== null &&
    usage.candidatesTokens !== null &&
    usage.thoughtsTokens !== null &&
    usage.cachedTokens !== null &&
    usage.totalTokens !== null
  );
}

/** usage → 台账形态：五字段齐备用 ok，否则 missing（绝不写零冒充，design 7.3）。 */
function toLedgerUsage(usage: CanonicalPaygUsage | null): PaygUsageInput {
  if (usage !== null && usageComplete(usage)) {
    return {
      status: 'ok',
      tokens: {
        promptTokens: usage.promptTokens as number,
        candidatesTokens: usage.candidatesTokens as number,
        thoughtsTokens: usage.thoughtsTokens as number,
        cachedTokens: usage.cachedTokens as number,
        totalTokens: usage.totalTokens as number,
      },
    };
  }
  return { status: 'missing', reason: 'usage_unavailable' };
}

/** usage → 结算用量：totalTokenCount 优先，部分/整体缺失退保守估值（design 6.2）。 */
function settleTokensOf(usage: CanonicalPaygUsage | null, estTokens: number): number {
  if (usage !== null && usage.totalTokens !== null) return usage.totalTokens;
  return estTokens;
}

/** 非流式成功响应的 OpenAI chat.completion JSON（design 5.4 翻译要点）。 */
function buildCompletionJson(
  response: CanonicalPaygResponse,
  paygAttemptId: string,
  createdAtSeconds: number,
  responseModel: string
): Record<string, unknown> {
  const message: Record<string, unknown> = { role: 'assistant', content: response.content };
  if (response.toolCalls.length > 0) {
    message.tool_calls = response.toolCalls.map((call) => ({
      id: call.id,
      type: 'function',
      function: { name: call.name, arguments: call.argumentsJson },
    }));
  }
  const body: Record<string, unknown> = {
    id: `chatcmpl-${paygAttemptId}`,
    object: 'chat.completion',
    created: createdAtSeconds,
    model: responseModel,
    choices: [
      {
        index: 0,
        message,
        finish_reason: response.finishReason,
      },
    ],
  };
  // usage 诚实纪律：五字段齐备才产出 OpenAI usage（thoughts/cached 只进台账，
  // 实施定案不进回程 body——New API 只消费 prompt/completion/total 三项）；
  // 缺失时整个 usage 键缺省，绝不写零冒充。
  if (response.usage !== null && usageComplete(response.usage)) {
    body.usage = {
      prompt_tokens: response.usage.promptTokens,
      completion_tokens: response.usage.candidatesTokens,
      total_tokens: response.usage.totalTokens,
    };
  }
  return body;
}

/** 流式分片 → OpenAI chat.completion.chunk SSE 帧（首片 role 由调用方单独发帧）。 */
function chunkToSseFrame(
  envelope: { id: string; created: number; model: string },
  chunk: PaygStreamChunk
): string | null {
  const base = { ...envelope, object: 'chat.completion.chunk' };
  if (chunk.kind === 'text') {
    return `data: ${JSON.stringify({
      ...base,
      choices: [{ index: 0, delta: { content: chunk.delta }, finish_reason: null }],
    })}\n\n`;
  }
  if (chunk.kind === 'tool_call') {
    return `data: ${JSON.stringify({
      ...base,
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              {
                index: 0,
                id: chunk.toolCall.id,
                type: 'function',
                function: { name: chunk.toolCall.name, arguments: chunk.toolCall.argumentsJson },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    })}\n\n`;
  }
  if (chunk.kind === 'finish') {
    return `data: ${JSON.stringify({
      ...base,
      choices: [{ index: 0, delta: {}, finish_reason: chunk.finishReason }],
    })}\n\n`;
  }
  return null; // usage 分片不逐片下发：缓冲后只在末尾写最后一帧（brief f）。
}

/** usage 分片 → OpenAI 末尾 usage 帧（空 choices 数组的 OpenAI include_usage 惯例）。 */
function usageToSseFrame(
  envelope: { id: string; created: number; model: string },
  usage: CanonicalPaygUsage
): string | null {
  if (!usageComplete(usage)) return null; // 部分缺失不下发半截 usage（诚实缺失）。
  return `data: ${JSON.stringify({
    ...envelope,
    object: 'chat.completion.chunk',
    choices: [],
    usage: {
      prompt_tokens: usage.promptTokens,
      completion_tokens: usage.candidatesTokens,
      total_tokens: usage.totalTokens,
    },
  })}\n\n`;
}

/** 编排器：状态机主体无内部状态（每次 run 全量判定），构造只存依赖。 */
export class FallbackOrchestrator {
  private readonly envEnabled: boolean;
  private readonly provider: OfficialApiProvider | undefined;
  private readonly snapshot: PaygConfigSnapshot;
  private readonly budget: Pick<BudgetStore, 'reserve' | 'settle' | 'getKill' | 'getSnapshot'>;
  private readonly metrics: PaygMetrics;
  private readonly ledger: PaygLedgerSink;
  private readonly alertEvents: PaygAlertEventWriter | undefined;
  private readonly timeoutMs: number;
  private readonly projectRef: string;
  private readonly credentialRef: string;
  private readonly logger: FallbackOrchestratorLogger | undefined;

  constructor(deps: FallbackOrchestratorDeps) {
    if (!Number.isFinite(deps.timeoutMs) || deps.timeoutMs <= 0) {
      throw new Error(`payg orchestrator timeoutMs must be a positive finite number, got '${String(deps.timeoutMs)}'`);
    }
    this.envEnabled = deps.envEnabled;
    this.provider = deps.provider;
    this.snapshot = deps.snapshot;
    this.budget = deps.budget;
    this.metrics = deps.metrics;
    this.ledger = deps.ledger;
    this.alertEvents = deps.alertEvents;
    this.timeoutMs = deps.timeoutMs;
    this.projectRef = deps.projectRef;
    this.credentialRef = deps.credentialRef;
    this.logger = deps.logger;
  }

  /** 执行一次受控兜底；判定序列见文件头注释 a–i。 */
  async run(input: FallbackOrchestratorInput): Promise<FallbackRunResult> {
    // a. 部署期总闸（防御性再查；装配层已保证关闭时不装编排器，不产指标）。
    if (!this.envEnabled) return { handled: false };

    const receivedAtMs = Date.now();
    const receivedAt = new Date(receivedAtMs).toISOString();
    const modelLabel = pickModelLabel(input.admittedModel, input.model);
    const policyIdLabel = input.grant.fallbackPolicyId ?? 'none';

    // b. 三重授权判定（design 4.1；快照 PG 读失败静默 decline，见头注释 b）。
    let settings: { enabled: boolean } | null;
    let policy: PaygPolicyRecord | null;
    try {
      settings = await this.snapshot.getSettings();
      policy =
        input.grant.fallbackPolicyId !== null
          ? await this.snapshot.getPolicy(input.grant.fallbackPolicyId)
          : null;
    } catch (error) {
      this.logger?.warn(
        { err: error, correlation_id: input.correlationId },
        'payg config snapshot read failed; declining fallback'
      );
      return { handled: false };
    }
    const grant = evaluateFallbackGrant({
      settings,
      caller: {
        fallbackEnabled: input.grant.fallbackEnabled,
        allowedFallbackFamilies: input.grant.allowedFallbackFamilies,
        fallbackPolicyId: input.grant.fallbackPolicyId,
      },
      policy:
        policy === null
          ? null
          : {
              enabled: policy.enabled,
              allowedModels: policy.allowedModels,
              triggerClasses: policy.triggerClasses,
            },
      model: input.model,
      triggerClass: input.triggerClass,
    });
    if (!grant.allowed || policy === null) {
      this.logger?.debug(
        { correlation_id: input.correlationId, trigger_class: input.triggerClass, reason: grant.allowed ? 'policy_missing' : grant.reason },
        'payg fallback declined'
      );
      this.metrics.incFallback({
        callerId: input.callerId,
        model: modelLabel,
        policyId: policyIdLabel,
        result: 'unauthorized',
      });
      return { handled: false };
    }

    // c. provider 未装配（无凭据，tasks 2.7 fail-closed 分支）。
    if (this.provider === undefined) {
      this.logger?.warn(
        { correlation_id: input.correlationId },
        'payg provider not configured; declining fallback'
      );
      this.metrics.incFallback({
        callerId: input.callerId,
        model: modelLabel,
        policyId: policyIdLabel,
        result: 'unauthorized',
      });
      return { handled: false };
    }

    // d. kill 强读（design 6.4：每请求直读 Redis，不走快照）。
    let kill;
    try {
      kill = await this.budget.getKill();
    } catch (error) {
      // 基础设施失败 fail closed：不是 unauthorized，转 503 admission_store_unavailable。
      throw new AppError('payg budget store unavailable', {
        code: 'admission_store_unavailable',
        cause: error,
      });
    }
    if (kill.active) {
      this.metrics.incFallback({
        callerId: input.callerId,
        model: modelLabel,
        policyId: policy.policyId,
        result: 'kill_switch',
      });
      throw new AppError('payg kill switch active; dispatch unavailable', {
        code: 'model_dispatch_unavailable',
      });
    }

    // e. 预算预留（design 6.2；幂等键=原池 attemptId）。
    const estTokens = estimateReserveTokens(input, policy);
    let reserve;
    try {
      reserve = await this.budget.reserve({
        policyId: policy.policyId,
        attemptId: input.attemptId,
        estTokens,
        dayTokenLimit: policy.dayTokenLimit,
        monthTokenLimit: policy.monthTokenLimit,
        dayRequestLimit: policy.dayRequestLimit,
        alertThresholdPct: policy.alertThresholdPct,
      });
    } catch (error) {
      throw new AppError('payg budget store unavailable', {
        code: 'admission_store_unavailable',
        cause: error,
      });
    }
    if (!reserve.granted) {
      this.metrics.incFallback({
        callerId: input.callerId,
        model: modelLabel,
        policyId: policy.policyId,
        result: 'budget_denied',
      });
      this.metrics.incAlert('hard_stop');
      // 硬停告警事件（tasks 4.4）：仅 reserve 返回 hardStop 的窗口写（脚本 SET NX
      // 已去重，每窗口每级别至多一条）；写入失败只 warn，绝不掩盖 payg_budget_exceeded。
      for (const period of reserve.hardStop) {
        void this.writeAlertEvent(
          { kind: 'payg_hard_stop', callerId: input.callerId, correlationId: input.correlationId,
            details: { policy_id: policy.policyId, period, reason: reserve.reason } },
          'payg hard stop alert event write failed'
        );
      }
      throw new AppError(`payg budget exceeded: ${reserve.reason}`, { code: 'payg_budget_exceeded' });
    }
    if (reserve.nearLimit.length > 0) {
      // 近限告警事件（tasks 4.4）：去重已由预留脚本 SET NX 完成；这里写事件 + 计数 +1。
      this.metrics.incAlert('near_limit');
      for (const period of reserve.nearLimit) {
        void this.writeAlertEvent(
          { kind: 'payg_near_limit', callerId: input.callerId, correlationId: input.correlationId,
            details: {
              policy_id: policy.policyId,
              period,
              alert_threshold_pct: policy.alertThresholdPct,
              est_tokens: estTokens,
            } },
          'payg near limit alert event write failed'
        );
      }
    }

    // f. provider 调用恰好一次（台账 attempt 新生成；映射在 provider 内严格解析）。
    const paygAttemptId = generateAttemptId();
    const providerContext: ProviderCallContext = {
      attemptId: paygAttemptId,
      correlationId: input.correlationId,
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
      timeoutMs: this.timeoutMs,
      credentialRef: this.credentialRef,
    };
    const canonical = buildCanonicalRequest(input, policy, modelLabel);
    if (input.stream) {
      return this.runStream(input, policy, canonical, providerContext, {
        paygAttemptId,
        estTokens,
        modelLabel,
        receivedAtMs,
        receivedAt,
      });
    }
    return this.runGenerate(input, policy, canonical, providerContext, {
      paygAttemptId,
      estTokens,
      modelLabel,
      receivedAtMs,
      receivedAt,
    });
  }

  /**
   * 告警事件转交（tasks 4.4）：fire-and-forget，端口缺失时跳过（测试桩便利位）；
   * 失败只 warn——告警链路故障不改变兜底主流程的对外语义。
   */
  private async writeAlertEvent(
    input: Parameters<NonNullable<FallbackOrchestratorDeps['alertEvents']>>[0],
    warnMessage: string
  ): Promise<void> {
    if (this.alertEvents === undefined) return;
    try {
      await this.alertEvents(input);
    } catch (error) {
      this.logger?.warn({ err: error }, warnMessage);
    }
  }

  // ---- 非流式路径（design 5.2 成功/失败分支） ----

  private async runGenerate(
    input: FallbackOrchestratorInput,
    policy: PaygPolicyRecord,
    canonical: CanonicalPaygRequest,
    ctx: ProviderCallContext,
    timing: { paygAttemptId: string; estTokens: number; modelLabel: string; receivedAtMs: number; receivedAt: string }
  ): Promise<FallbackRunResult> {
    // 头未发出，provider 失败可安全走映射错误（headersSent=false 保证）。
    let response: CanonicalPaygResponse;
    const callStartMs = Date.now();
    try {
      response = await this.mustProvider().generate(canonical, ctx);
    } catch (error) {
      await this.recordFailure(input, policy, timing, error, {
        startedAt: null,
        firstChunkMs: null,
        callStartMs,
      });
      if (error instanceof PaygProviderErrorClass) throw mapProviderErrorToAppError(error);
      throw error; // provider 契约外的意外异常：按 500 上抛，不伪装成上游错误。
    }

    // 成功：OpenAI completion JSON 经 sink 回程（200 + application/json）。
    const body = buildCompletionJson(
      response,
      timing.paygAttemptId,
      Math.floor(timing.receivedAtMs / 1000),
      input.model
    );
    const startedAtMs = Date.now();
    input.sink.onHeaders({ status: 200, contentType: 'application/json' });
    input.sink.write(new TextEncoder().encode(JSON.stringify(body)));
    input.sink.end();

    await this.recordSuccess(input, policy, timing, response.usage, {
      startedAtMs,
      firstChunkMs: startedAtMs - timing.receivedAtMs,
      callStartMs,
    });
    return { handled: true };
  }

  // ---- 流式路径 ----

  private async runStream(
    input: FallbackOrchestratorInput,
    policy: PaygPolicyRecord,
    canonical: CanonicalPaygRequest,
    ctx: ProviderCallContext,
    timing: { paygAttemptId: string; estTokens: number; modelLabel: string; receivedAtMs: number; receivedAt: string }
  ): Promise<FallbackRunResult> {
    // 首片先取再发头：provider.stream 的 HTTP/连接级失败在首次 next 时抛
    // PaygProviderError（gemini-dev-provider 头注释），此时头未发出，仍可走失败映射，
    // 避免先发 200 再立刻 [DONE] 的伪成功流。
    const callStartMs = Date.now();
    const iterator = this.mustProvider().stream(canonical, ctx)[Symbol.asyncIterator]();
    let firstResult: IteratorResult<PaygStreamChunk>;
    try {
      firstResult = await iterator.next();
    } catch (error) {
      await this.recordFailure(input, policy, timing, error, {
        startedAt: null,
        firstChunkMs: null,
        callStartMs,
      });
      if (error instanceof PaygProviderErrorClass) throw mapProviderErrorToAppError(error);
      throw error;
    }

    // 首片已到：SSE 头 + role 首帧，再逐片写增量。
    const startedAtMs = Date.now();
    const firstChunkMs = startedAtMs - timing.receivedAtMs;
    input.sink.onHeaders({ status: 200, contentType: 'text/event-stream' });
    const envelope = {
      id: `chatcmpl-${timing.paygAttemptId}`,
      created: Math.floor(timing.receivedAtMs / 1000),
      model: input.model,
    };
    input.sink.write(
      new TextEncoder().encode(
        `data: ${JSON.stringify({
          ...envelope,
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }],
        })}\n\n`
      )
    );

    let lastUsage: CanonicalPaygUsage | null = null;
    let streamFailed = false;
    let failure: { error: unknown; resultClass: ProviderResultClass } | undefined;
    let current = firstResult;
    while (!current.done) {
      const chunk = current.value;
      if (chunk.kind === 'usage') {
        // usage 分片缓冲不逐片下发（brief f：末尾只写最后一帧 usage）。
        if (chunk.usage !== null) lastUsage = chunk.usage;
      } else {
        const frame = chunkToSseFrame(envelope, chunk);
        if (frame !== null) input.sink.write(new TextEncoder().encode(frame));
      }
      try {
        current = await iterator.next();
      } catch (error) {
        // 流中失败：响应头已发出，只能截断，不能改状态码（design 5.1）。记账照常，
        // 绝不抛错让错误处理器改写已提交的响应；契约外异常按 provider_error 记账。
        const resultClass = error instanceof PaygProviderErrorClass ? error.resultClass : 'provider_error';
        this.logger?.warn(
          { err: error, correlation_id: input.correlationId, payg_attempt_id: timing.paygAttemptId },
          'payg upstream stream failed mid-flight; truncating SSE response'
        );
        streamFailed = true;
        failure = { error, resultClass };
        break;
      }
    }

    if (streamFailed && failure !== undefined) {
      // 截断收尾（幂等）；不再发 [DONE]（半截流让客户端按断流处置）。
      input.sink.end();
      await this.recordFailure(input, policy, timing, failure.error, {
        startedAt: new Date(startedAtMs).toISOString(),
        firstChunkMs,
        callStartMs,
        resultClassOverride: failure.resultClass,
      });
      return { handled: true };
    }

    // 自然结束：末尾 usage 帧（有则补）+ [DONE] + end。
    if (lastUsage !== null) {
      const usageFrame = usageToSseFrame(envelope, lastUsage);
      if (usageFrame !== null) input.sink.write(new TextEncoder().encode(usageFrame));
    }
    input.sink.write(new TextEncoder().encode(SSE_DONE_FRAME));
    input.sink.end();

    await this.recordSuccess(input, policy, timing, lastUsage, {
      startedAtMs,
      firstChunkMs,
      callStartMs,
    });
    return { handled: true };
  }

  // ---- 结算与台账（brief g/h/i） ----

  /**
   * 成功记账：settle（actual 或 est）→ 台账 success → 指标。settle/ledger 失败只 warn
   * 不掩盖（响应已发出，design 5.2 i）；预留键 10 分钟 TTL 兜底未结算残留。
   */
  private async recordSuccess(
    input: FallbackOrchestratorInput,
    policy: PaygPolicyRecord,
    timing: { paygAttemptId: string; estTokens: number; modelLabel: string; receivedAtMs: number; receivedAt: string },
    usage: CanonicalPaygUsage | null,
    marks: { startedAtMs: number; firstChunkMs: number; callStartMs: number }
  ): Promise<void> {
    const settleTokens = settleTokensOf(usage, timing.estTokens);
    try {
      await this.budget.settle({
        policyId: policy.policyId,
        attemptId: input.attemptId,
        reservedTokens: timing.estTokens,
        usedTokens: settleTokens,
      });
    } catch (error) {
      this.logger?.warn(
        { err: error, correlation_id: input.correlationId, payg_attempt_id: timing.paygAttemptId },
        'payg budget settle failed after success; reservation will expire by TTL'
      );
    }
    const finishedAtMs = Date.now();
    try {
      await this.ledger.record({
        callerId: input.callerId,
        correlationId: input.correlationId,
        attemptId: timing.paygAttemptId,
        model: input.model.length > 0 ? input.model : timing.modelLabel,
        provider: 'gemini-dev',
        projectRef: this.projectRef,
        credentialRef: this.credentialRef,
        status: 'success',
        errorClass: null,
        firstChunkMs: marks.firstChunkMs,
        totalMs: finishedAtMs - timing.receivedAtMs,
        receivedAt: timing.receivedAt,
        startedAt: new Date(marks.startedAtMs).toISOString(),
        finishedAt: new Date(finishedAtMs).toISOString(),
        usage: toLedgerUsage(usage),
      });
    } catch (error) {
      this.logger?.warn(
        { err: error, correlation_id: input.correlationId, payg_attempt_id: timing.paygAttemptId },
        'payg ledger record failed; channel3 event lost'
      );
    }
    this.metrics.incFallback({
      callerId: input.callerId,
      model: timing.modelLabel,
      policyId: policy.policyId,
      result: 'success',
    });
    this.metrics.observeDuration({
      callerId: input.callerId,
      model: timing.modelLabel,
      result: 'success',
      durationMs: Math.max(0, finishedAtMs - marks.callStartMs),
    });
  }

  /**
   * 失败记账：settle 释放（used=已观测 usage 或 0）→ 台账 failed（脱敏分类）→
   * 指标。settle/ledger 失败只 warn，绝不吞掉调用方随后抛出的映射错误（brief i）。
   */
  private async recordFailure(
    input: FallbackOrchestratorInput,
    policy: PaygPolicyRecord,
    timing: { paygAttemptId: string; estTokens: number; modelLabel: string; receivedAtMs: number; receivedAt: string },
    error: unknown,
    marks: { startedAt: string | null; firstChunkMs: number | null; callStartMs: number; resultClassOverride?: ProviderResultClass }
  ): Promise<void> {
    const resultClass: ProviderResultClass =
      marks.resultClassOverride ??
      (error instanceof PaygProviderErrorClass ? error.resultClass : 'provider_error');
    try {
      await this.budget.settle({
        policyId: policy.policyId,
        attemptId: input.attemptId,
        reservedTokens: timing.estTokens,
        // 失败路径无完整 usage 可回补：释放预留即可（部分 usage 语义归 ledger 缺失标记）。
        usedTokens: 0,
      });
    } catch (settleError) {
      this.logger?.warn(
        { err: settleError, correlation_id: input.correlationId, payg_attempt_id: timing.paygAttemptId },
        'payg budget settle failed after provider failure; reservation will expire by TTL'
      );
    }
    const finishedAtMs = Date.now();
    try {
      await this.ledger.record({
        callerId: input.callerId,
        correlationId: input.correlationId,
        attemptId: timing.paygAttemptId,
        model: input.model.length > 0 ? input.model : timing.modelLabel,
        provider: 'gemini-dev',
        projectRef: this.projectRef,
        credentialRef: this.credentialRef,
        status: 'failed',
        errorClass: resultClass,
        firstChunkMs: marks.firstChunkMs,
        totalMs: finishedAtMs - timing.receivedAtMs,
        receivedAt: timing.receivedAt,
        startedAt: marks.startedAt,
        finishedAt: new Date(finishedAtMs).toISOString(),
        usage: { status: 'missing', reason: missingReasonForResultClass(resultClass) },
      });
    } catch (ledgerError) {
      this.logger?.warn(
        { err: ledgerError, correlation_id: input.correlationId, payg_attempt_id: timing.paygAttemptId },
        'payg ledger record failed; channel3 failure event lost'
      );
    }
    this.metrics.incFallback({
      callerId: input.callerId,
      model: timing.modelLabel,
      policyId: policy.policyId,
      result: resultClass,
    });
    this.metrics.observeDuration({
      callerId: input.callerId,
      model: timing.modelLabel,
      result: resultClass,
      durationMs: Math.max(0, finishedAtMs - marks.callStartMs),
    });
  }

  /** provider 非空断言（run 已在 c 分支拦截 undefined；此处只为收窄类型）。 */
  private mustProvider(): OfficialApiProvider {
    if (this.provider === undefined) {
      throw new Error('payg provider disappeared between authorization and call');
    }
    return this.provider;
  }
}
