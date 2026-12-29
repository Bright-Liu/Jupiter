import type { IdentityRepository, PoolIdentityRecord } from './identity-repository.js';
import type {
  IdentityStateEntry,
  IdentityStateStore,
  StickyBinding,
} from './identity-state-store.js';
import type { IdentityState } from '@jupiter/contracts';
import { CANDIDATE_EXCLUSION_REASONS } from './candidate-selector.js';
import type { CandidateSelector, CandidateExclusion } from './candidate-selector.js';
import type { SchedulingEventRepository } from './scheduling-event-repository.js';
import type { DispatchReliabilityMetrics } from './reliability-metrics.js';
import type { RoundContentSink, SeatAgentClient, SeatDispatchResult } from './seat-agent.js';
import type { SchedulingSessionKey } from './session-resolver.js';
import type { StickyManager } from './sticky-manager.js';
import { SchedulingUnavailableError } from './scheduling-errors.js';

/**
 * 派发服务（tasks.md 2.3 后半 + 2.4）：「准入后 → 选身份 → 占用 → 派发 → 释放」全链路。
 *
 * 一回合的流程（design D3 派发流水线的调度侧主干）：
 * 1. 请求级预检：signal 已 abort 直接返回 cancelled（未选身份、未占用、未记事件）。
 * 2. 候选过滤（CandidateSelector）+ 粘滞解析（StickyManager）：
 *    - 粘滞命中且绑定身份仍在候选 → 直接用绑定身份（不重新打分），且只尝试绑定身份——
 *      粘滞语义严格，不为凑并发静默改道他人；绑定身份占用失败按无可用身份拒绝。
 *    - 绑定身份被排除 → 按排除原因分流（REBIND_ELIGIBLE_REASONS 白名单）：只有身份冻结
 *      （state_frozen/tos_frozen）、用完退出（quota_exhausted）或认证不可恢复（disabled）
 *      才重建绑定——记下排除原因作 rebindReason，从候选重选，重绑定（含 sticky_rebind
 *      事件与原因）在本回合派发成功后经 StickyManager.bind 落库，新绑定上游会话 id 从
 *      agent 返回值取（brief 指定）。白名单外的排除（并发满、冷却、限速、模型不匹配、
 *      Pod 不健康、熔断、模型封锁等暂态/配置类问题）不重建绑定：会话迁移修不了它们，
 *      本回合按无可用身份拒绝并保留绑定（事件 details 带绑定身份与排除原因）。派发不
 *      成功不落新绑定：上游错误不换号（处置归 Task 9），取消/超时的会话去留未定，都不
 *      该提前改写粘滞指向。
 *    - 绑定指向已从 PG 删除的身份（候选与排除名单都没有它）→ 悬空绑定：先 sticky.clear
 *      再按无可用身份拒绝（details 记哨兵 binding_dangling，不进 rebindReason），下回合
 *      起按无绑定会话正常选身份。
 *    - 无绑定 → 按候选序（identityId 字典序）取第一个。
 * 3. 原子占用：acquireInflightSlot 按候选序逐个尝试（选择与占用之间的并发满由条件式占用
 *    兜住）；全部失败按无可用身份处理。两种无可用身份（无候选 / 全部占用失败）都发生在
 *    调用 agent 之前（tasks.md 2.4 铁律）：先 append `dispatch_unavailable` 事件，再抛
 *    SchedulingUnavailableError，绝不发起任何 agent 调用。
 * 4. 占用成功后 CAS 状态 busy（pod=构造注入的 POD_ID）：先 getState 读现值，CAS 期望代次
 *    失败（并发方动过）重读重试 ≤ CAS_RETRY_ROUNDS 轮后放弃本次状态迁移——租约已持有的
 *    占用不受影响，照常派发与释放。
 * 5. 派发：agent.dispatch 与本地超时（timeoutMs）竞速。超时路径 cancel agent（对已结束
 *    引用是 no-op）、释放租约、CAS 回 warm_idle；signal abort 由 agent 契约短路为
 *    client_cancelled，同样走取消收尾。
 * 6. 释放：租约 release 幂等（重复 release 返回 false 不抛）；completed/cancelled/timeout
 *    CAS 回 warm_idle（pod 沿用现值——busy 由本实例写入时即 POD_ID），CAS 读现值后命中
 *    故障处置态（frozen/cooldown/rate_limited，RELEASE_BLOCKING_STATES）即放弃迁移——
 *    重读重试不能「追」上 fault-handler 的并发处置写、把处置态盲写回 warm_idle（镜像
 *    fault-handler 的 frozen 守卫）；租约释放与收尾事件不受影响。结果为 upstream_error
 *    时状态迁移交给 Task 9 故障处理器：本任务只释放租约并记 `dispatch_finished` 事件，
 *    不换号、不迁移状态。agent 抛契约外异常按 upstream_error 兜底（同样只释放不迁移）。
 * 7. 收尾事件：`dispatch_finished` 正常/取消/超时/上游错误收尾都记，details 带 outcome
 *    （另附 leaseId 供审计与幂等验证；失败附 errorClass/httpStatus）。完成回合先记事件
 *    再落绑定：绑定写失败不连带丢已完成回合的收尾台账。
 *
 * retryAfterSeconds（2.4）：全池最早冷却截止的剩余秒数——逐个被排除身份读 PG
 * cooldownUntil（identities.findById）与 rate429 冷却截止（store.getRate429），取最早的未来
 * 截止向上取整到秒；一个截止都拿不到（如仅 quota_exhausted、model_mismatch 排除）兜底 30s。
 * Redis state=cooldown 但 PG 无截止贡献不了时间，计入兜底。这是拒绝响应 Retry-After 的
 * 建议值，不承诺到点必有身份可用。
 *
 * 构造依赖与 brief 消费清单的偏差说明（StateReconciler 同款先例）：brief 只列
 * sticky/selector/store/agent/events/podId，但「最早冷却截止」需要 PG 权威的 cooldownUntil，
 * CandidateSelector 的输出只有排除原因不带截止时刻，故追加第 6 项
 * `identities: Pick<IdentityRepository, 'findById'>`，只读不写。
 *
 * harden-dispatch-state-machine 增补（design D3/D4）：占用成功并 CAS busy 后启动在途
 * 租约续期定时器（默认开，间隔 floor(TTL/3)，lost 停表、failed 下拍重试、终态统一
 * stop）；resolveBinding 命中非悬空绑定时 best-effort 粘滞续期（默认开，失败不阻断）。
 * 两者的结果都进已登记指标，开关关闭时行为与本文件旧版完全一致。
 *
 * DispatchOutcome 的 'unavailable' 分支按 brief 逐字保留在 union 里，但 dispatchRound 对
 * 无可用身份一律抛 SchedulingUnavailableError（brief 指定的失败信号），不会以该 status
 * 正常返回；调用方 catch 后可自行组装该 outcome。
 *
 * 连接纪律：全部依赖注入，本类不建连接、不关闭连接、不持有回合外的本地状态。
 */

/** 回合终态：正常完成 / 客户端取消 / 本地或上游超时 / 上游错误 / 无可用身份（仅类型面）。 */
export type DispatchStatus = 'completed' | 'cancelled' | 'timeout' | 'upstream_error' | 'unavailable';

/** 一回合的终态载荷：completed 带 identityId+upstreamSessionId；重绑定附 rebindReason。 */
export interface DispatchOutcome {
  status: DispatchStatus;
  identityId?: string;
  upstreamSessionId?: string;
  /** 无可用身份时的建议重试间隔（秒）；与 SchedulingUnavailableError.retryAfterSeconds 同值。 */
  retryAfterSeconds?: number;
  /** 本回合发生了粘滞重绑定时为绑定身份的排除原因（CANDIDATE_EXCLUSION_REASONS 词汇）。 */
  rebindReason?: string;
  /** upstream_error 时 agent 结果携带的错误分类与 HTTP 状态（故障处置与排障用）。 */
  errorClass?: string;
  httpStatus?: number;
  /** upstream_error 时上游错误文本（截断后）；供错误分类器匹配，不进调用方响应体。 */
  upstreamMessage?: string;
}

/** dispatchRound 的输入：会话键恒为 resolveSessionKey 产物，attemptId 作 agent attemptRef。 */
export interface DispatchRoundRequest {
  callerId: string;
  model: string;
  correlationId: string;
  session: SchedulingSessionKey;
  attemptId: string;
  /** 客户端取消信号：入口已 abort 直接短路；派发中 abort 由 agent 以 client_cancelled 结束。 */
  signal?: AbortSignal;
  /** 本地回合超时（毫秒）：超时即放弃等待并 cancel agent，不等 agent 自行结论。 */
  timeoutMs: number;
  /** OpenAI 请求面消息（chat completions messages 数组）；经 agent 转发到上游。 */
  messages?: unknown;
  /** OpenAI 流式开关；缺省按非流式。 */
  stream?: boolean;
  /**
   * OpenAI stream_options 透传（add-anthropic-messages-api tasks 3.4，additive 扩展）：
   * 仅 Anthropic messages 流式处理器注入 `{includeUsage:true}`，让上游 SSE 发 usage 帧；
   * chat 处理器不传，请求体与既有字节直通行为完全不变。
   */
  streamOptions?: { includeUsage?: boolean };
  /**
   * 内容回程 sink：上游内容字节在回合进行中经它逐段回传调用方（add-seat-dispatch）。
   * dispatch 仍在回合终态才 resolve；sink 未提供时调度行为与旧版完全一致（无内容回程）。
   */
  sink?: RoundContentSink;
}

/**
 * 上游故障处置回调（tasks.md 3.x FaultHandler 接线点，add-seat-dispatch 2.2 装配）：
 * upstream_error 终态收尾（租约已释放、dispatch_finished 已记）之后调用。实现侧做
 * classifyUpstreamError 分类并按需走 FaultHandler.handle429/handle403；抛错向上传播
 * （接线/基础设施错误显式暴露，不静默降级）。缺省（未装配）时维持旧行为：只释放不处置。
 */
export type UpstreamFaultDisposition = (input: {
  identityId: string;
  httpStatus?: number;
  errorClass?: string;
  message?: string;
  model: string;
  correlationId: string;
  /**
   * 上游 429 携带的重置时刻（epoch 毫秒；缺省=上游未提供）。评审修复接线：
   * HttpSeatAgent 防御式提取（Retry-After 头/错误体字段），handle429 的
   * resetTime 优先语义自本字段生效，此前唯一调用点从不传入、承诺成死路径。
   */
  upstreamResetTimeMs?: number;
}) => Promise<void>;

/** 首次派发成功后的绑定 reason（无既有绑定时 StickyManager.bind 不记事件）。 */
const FIRST_DISPATCH_BIND_REASON = 'first_dispatch';

/** 无可用身份兜底重试间隔（秒）：全池拿不到任何冷却截止时的保守建议值（brief 钉死）。 */
export const DEFAULT_RETRY_AFTER_SECONDS = 30;

/** 并发租约默认 TTL（毫秒）：应大于最大回合超时，租约中途过期会让并发计数短暂失真。 */
export const DEFAULT_LEASE_TTL_MS = 120_000;

/** 状态 CAS 失败后的重读重试轮数上限（总尝试 = 1 + 该值），仍失败放弃本次状态迁移。 */
const CAS_RETRY_ROUNDS = 2;

/**
 * 允许触发粘滞重绑定的排除原因白名单（CANDIDATE_EXCLUSION_REASONS 的子集）：
 * 只有身份冻结（state_frozen / tos_frozen）、用完退出（quota_exhausted）或认证不可恢复
 * （disabled，认证隔离落库的持久标记）时才允许重建绑定。白名单外的排除是暂态或配置类
 * 问题（concurrency_full / cooldown / state_cooldown / rate_limited / model_mismatch /
 * pod_unhealthy / channel_breaked / model_blocked 等），会话迁移修不了它们——本回合按
 * 无可用身份拒绝并保留绑定，绝不把会话永久迁走。
 */
export const REBIND_ELIGIBLE_REASONS = [
  CANDIDATE_EXCLUSION_REASONS.stateFrozen,
  CANDIDATE_EXCLUSION_REASONS.tosFrozen,
  CANDIDATE_EXCLUSION_REASONS.disabled,
  CANDIDATE_EXCLUSION_REASONS.quotaExhausted,
] as const;

/** 白名单成员判定：reason 是运行期字符串（词汇表值），按字符串序查找。 */
function isRebindEligibleReason(reason: string): boolean {
  return (REBIND_ELIGIBLE_REASONS as readonly string[]).includes(reason);
}

/**
 * DispatchService 的选择器最小端口（complete-capacity-runtime D4.3）：CandidateSelector 含
 * 私有字段，TS 结构化类型下 DrainExclusionSelector 不是其子类型，直接注入会 tsc 报错。
 * 放宽为只依赖 select 的结构端口后，排空过滤包装器（capacity/drain-gate.ts）可直接注入；
 * 运行时行为零变化（本类只调用 select）。'draining' 不在 REBIND_ELIGIBLE_REASONS，
 * 绑定到被排除身份的粘滞会话保留原绑定、不重绑定、不调用上游（design D4.4）。
 */
export type DispatchSelector = Pick<CandidateSelector, 'select'>;

/**
 * 释放路径放弃回迁 warm_idle 的故障处置态：frozen（非槽位终态）、cooldown（pod 已清）、
 * rate_limited（限速处置）。CAS 重读重试会「追」上并发写入——fault-handler 刚写的处置态
 * 会被释放回合的 warm_idle 盲写覆盖，故读现值后命中处置态即放弃迁移（镜像 fault-handler
 * writeTransition 的 frozen 守卫，守卫集按处置语义扩到三类故障态）。租约释放与收尾事件
 * 不受守卫影响，照常进行。
 */
const RELEASE_BLOCKING_STATES: ReadonlySet<IdentityState> = new Set<IdentityState>([
  'frozen',
  'cooldown',
  'rate_limited',
]);

/** 占用与状态迁移时段的当前毫秒；唯一时间源，测试经 timeoutMs/存储 TTL 控制时序。 */
function nowMs(): number {
  return Date.now();
}

/** 结构化事件日志最小面（pino Logger 结构性满足，测试注入捕获桩）。 */
export interface DispatchServiceLogger {
  warn(obj: Record<string, unknown>, message: string): void;
}

/** 续期定时器句柄：stop 幂等清表，回合终态路径统一调用（design D3）。 */
export interface LeaseRenewalTimer {
  stop(): void;
}

export class DispatchService {
  private readonly sticky: StickyManager;
  private readonly selector: DispatchSelector;
  private readonly store: IdentityStateStore;
  private readonly identities: Pick<IdentityRepository, 'findById'>;
  private readonly events: SchedulingEventRepository;
  private readonly agent: SeatAgentClient;
  /** 本副本标识：CAS busy 时写入 entry.pod，供健康判定与排查归属。 */
  private readonly podId: string;
  private readonly resolveOwner?: (identityId: string) => { podName: string; baseUrl: string } | null;
  private readonly leaseTtlMs: number;
  /** 租约续期开关（DISPATCH_LEASE_RENEW_ENABLED，默认 true；关闭时回合零续期定时器）。 */
  private readonly leaseRenewEnabled: boolean;
  /** 续期间隔（毫秒）：默认 floor(TTL/3)，配置层已保证 0 < interval < TTL。 */
  private readonly leaseRenewIntervalMs: number;
  /** 粘滞命中续期开关（SCHEDULING_STICKY_RENEW_ENABLED，默认 true）。 */
  private readonly stickyRenewEnabled: boolean;
  private readonly metrics?: DispatchReliabilityMetrics;
  private readonly logger?: DispatchServiceLogger;
  private readonly onUpstreamError?: UpstreamFaultDisposition;

  constructor(deps: {
    sticky: StickyManager;
    /** 选择器最小端口（DispatchSelector）：裸 CandidateSelector 或外层排空包装器皆可注入。 */
    selector: DispatchSelector;
    store: IdentityStateStore;
    /** PG 身份库存的最小读取面（最早冷却截止的权威来源），本类只调 findById。 */
    identities: Pick<IdentityRepository, 'findById'>;
    events: SchedulingEventRepository;
    agent: SeatAgentClient;
    podId: string;
    /**
     * 执行属主解析（add-pool-multinode tasks 2.1/design D4，可选）：多节点模式下
     * 由装配层注入 SeatAgentDirectory 的查表函数——busy 状态条目的 pod 字段写属主
     * Pod 名而非本 router 副本；resolver 返回 null（映射缺条目，装配层 fail-closed
     * 之前的防御路径）或未注入（单节点回退）时保持既有 router podId 语义。
     * podId 本体保留：harden-dispatch-state-machine 的副本心跳/死节点对账仍以
     * router Pod 标识为准（两平面字段语义拆分，见 design D3 裁决 2/D11）。
     */
    resolveOwner?: (identityId: string) => { podName: string; baseUrl: string } | null;
    /** 并发租约 TTL（毫秒），默认 DEFAULT_LEASE_TTL_MS；同一身份宜保持统一 TTL。 */
    leaseTtlMs?: number;
    /** 租约续期开关，默认 true（harden-dispatch-state-machine D3）。 */
    leaseRenewEnabled?: boolean;
    /** 续期间隔（毫秒），默认 floor(leaseTtlMs/3)。 */
    leaseRenewIntervalMs?: number;
    /** 粘滞命中续期开关，默认 true（harden-dispatch-state-machine D4）。 */
    stickyRenewEnabled?: boolean;
    /** 可靠性指标（续期/粘滞续期计数）；缺省不计数。 */
    metrics?: DispatchReliabilityMetrics;
    /** 结构化日志（续期 lost/failed 与粘滞续期失败 warn）；缺省静默。 */
    logger?: DispatchServiceLogger;
    /** 上游故障处置回调（FaultHandler 接线点）；缺省时 upstream_error 只释放不处置。 */
    onUpstreamError?: UpstreamFaultDisposition;
  }) {
    this.sticky = deps.sticky;
    this.selector = deps.selector;
    this.store = deps.store;
    this.identities = deps.identities;
    this.events = deps.events;
    this.agent = deps.agent;
    this.podId = deps.podId;
    this.resolveOwner = deps.resolveOwner;
    this.leaseTtlMs = deps.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS;
    this.leaseRenewEnabled = deps.leaseRenewEnabled ?? true;
    this.leaseRenewIntervalMs = deps.leaseRenewIntervalMs ?? Math.floor(this.leaseTtlMs / 3);
    this.stickyRenewEnabled = deps.stickyRenewEnabled ?? true;
    this.metrics = deps.metrics;
    this.logger = deps.logger;
    this.onUpstreamError = deps.onUpstreamError;
  }

  /** 跑一回合：选身份 → 占用 → CAS busy → 派发 → 释放/迁移/记事件。 */
  async dispatchRound(req: DispatchRoundRequest): Promise<DispatchOutcome> {
    if (!Number.isFinite(req.timeoutMs) || req.timeoutMs <= 0) {
      throw new Error(`dispatchRound rejected: timeoutMs must be a positive number of milliseconds, got ${req.timeoutMs}`);
    }
    // 请求级预检：调用方已经放弃的回合不做任何选身份/占用/事件动作。
    if (req.signal?.aborted) return { status: 'cancelled' };

    const selection = await this.selector.select({ model: req.model });
    const binding = await this.sticky.resolveBinding(req.session);

    // 粘滞裁决：命中则只试绑定身份；被排除则按原因分流——重绑定白名单内才重建绑定，
    // 白名单外（暂态/配置类排除）与悬空绑定（身份已从 PG 删除）都按无可用身份拒绝且
    // 不动绑定；无绑定按候选序。
    let orderedCandidates: PoolIdentityRecord[];
    let rebindReason: string | undefined;
    if (binding !== null) {
      const stickyRecord = selection.candidates.find((record) => record.identityId === binding.identityId);
      if (stickyRecord !== undefined) {
        // 命中即续期（D4）：活跃长会话不因固定 TTL 静默断上下文。
        await this.renewStickyOnHit(req.session);
        orderedCandidates = [stickyRecord];
      } else {
        const exclusionReason = selection.excluded.find(
          (entry) => entry.identityId === binding.identityId
        )?.reason;
        if (exclusionReason === undefined) {
          // 绑定指向的身份既不在候选也不在排除名单：身份已从 PG 删除，绑定悬空。
          // 悬空绑定不续期（本回合就要清掉它）：先 clear（下回合起按无绑定会话正常选
          // 身份），本回合按无可用拒绝；哨兵 binding_dangling 记入事件 details，不进
          // rebindReason。
          await this.sticky.clear(req.session);
          return await this.rejectUnavailable(req, selection.excluded, 'selection', {
            identityId: binding.identityId,
            reason: 'binding_dangling',
          });
        }
        // 命中即续期（D4，与本轮是否最终成功派发无关）：被暂态原因拒绝的会话仍是活跃
        // 会话，保留绑定利于客户端重试；重绑定路径最终 bind 覆盖写，续期只是过渡延寿。
        await this.renewStickyOnHit(req.session);
        if (!isRebindEligibleReason(exclusionReason)) {
          // 白名单外的排除不重建绑定：会话迁移修不了暂态/配置类问题，拒绝并保留绑定。
          return await this.rejectUnavailable(req, selection.excluded, 'selection', {
            identityId: binding.identityId,
            reason: exclusionReason,
          });
        }
        rebindReason = exclusionReason;
        orderedCandidates = selection.candidates;
      }
    } else {
      orderedCandidates = selection.candidates;
    }

    // 原子占用：逐候选尝试（粘滞命中时序列只有绑定身份）；全部失败同无可用身份，仍未调 agent。
    let acquired: { record: PoolIdentityRecord; leaseId: string } | null = null;
    for (const record of orderedCandidates) {
      const slot = await this.store.acquireInflightSlot(record.identityId, record.maxConcurrency, this.leaseTtlMs);
      if (slot.ok) {
        acquired = { record, leaseId: slot.leaseId };
        break;
      }
    }
    if (acquired === null) {
      return await this.rejectUnavailable(
        req,
        selection.excluded,
        orderedCandidates.length > 0 ? 'occupancy' : 'selection'
      );
    }

    const { record, leaseId } = acquired;
    const identityId = record.identityId;
    // 粘滞命中带原上游会话号续会话；新身份（首派或重绑定）从空会话开始。
    const carriedUpstreamSessionId = binding !== null && binding.identityId === identityId
      ? binding.upstreamSessionId
      : null;

    // 占用成功 → 属主解析（多节点查表；fail-closed=映射缺条目/模板缺失 → 503 不发起
    // agent 调用，design D4），CAS busy（pod=执行属主；单节点=本实例）。
    // 迁移失败不阻断派发：租约已持有，照常进行。
    // 属主解析的两条失败路径（resolver 抛错/返回 null）都必须先释放刚占到的租约再拒绝：
    // 此处尚在租约续期 try/finally 之前，直接抛会把并发坑占满 TTL（maxConcurrency=1 时
    // 即整身份锁死，评审 P0）。拒绝走 dispatch_unavailable 事件 reason=owner_unresolved
    // （seat-agent-directory 头注释承诺、此前从未落地）。
    let owner: { podName: string; baseUrl: string } | null = null;
    if (this.resolveOwner !== undefined) {
      let resolveFailure: unknown = null;
      try {
        owner = this.resolveOwner(identityId);
      } catch (error) {
        resolveFailure = error;
      }
      if (resolveFailure !== null || owner === null) {
        await this.store.releaseInflightLease(identityId, leaseId);
        await this.events.append({
          identityId,
          callerId: req.callerId,
          kind: 'dispatch_unavailable',
          reason: 'owner_unresolved',
          correlationId: req.correlationId,
          details: { model: req.model, stage: 'owner', retryAfterSeconds: 30, leaseId },
        });
        if (resolveFailure !== null) throw resolveFailure;
        throw new SchedulingUnavailableError('dispatch owner unresolved for identity', 30);
      }
    }
    await this.casTransition(identityId, () => this.busyEntry(owner?.podName ?? null));

    // 长回合租约续期（harden-dispatch-state-machine D3 / tasks.md 6.2）：CAS busy 后启动，
    // 间隔 DISPATCH_LEASE_RENEW_INTERVAL_MS（默认 floor(TTL/3)）。try/finally 保证
    // completed/cancelled/timeout/upstream_error 与任何异常路径都不遗留定时器。
    const leaseRenewal = this.startLeaseRenewal(identityId, leaseId);
    try {
      const result = await this.runAgentRound(req, identityId, carriedUpstreamSessionId, leaseId, owner?.baseUrl);
      return await this.settleRound(req, {
        identityId,
        leaseId,
        binding,
        rebindReason,
        result,
        targetBaseUrl: owner?.baseUrl,
      });
    } finally {
      leaseRenewal?.stop();
    }
  }

  // ---- 在途租约续期与粘滞命中续期（harden-dispatch-state-machine D3/D4） ----

  /**
   * 启动本回合的租约续期定时器：间隔 leaseRenewIntervalMs，每拍调
   * renewInflightLease 续同一 leaseId。续期结果计
   * jupiter_dispatch_lease_renewals_total{result}：renewed 正常；lost 表示 field 已过期
   * 或消失（记 warn 并停止本轮续期，但不强行中止上游回合——进程内没有安全中止 agy
   * 回合的手段，最终 release 仍是幂等 no-op）；failed 为 Redis 命令异常（下一节拍重试，
   * 定时器不自杀）。开关关闭时返回 undefined（不创建定时器）。timer unref。
   */
  private startLeaseRenewal(identityId: string, leaseId: string): LeaseRenewalTimer | undefined {
    if (!this.leaseRenewEnabled) return undefined;
    const timer = setInterval(() => {
      void this.renewLeaseOnce(identityId, leaseId, timer);
    }, this.leaseRenewIntervalMs);
    timer.unref();
    return {
      stop: () => {
        clearInterval(timer);
      },
    };
  }

  /** 单拍续期：renewed/lost/failed 三态计数与告警；lost 停表，failed 留表下拍重试。 */
  private async renewLeaseOnce(
    identityId: string,
    leaseId: string,
    timer: NodeJS.Timeout
  ): Promise<void> {
    try {
      const result = await this.store.renewInflightLease(identityId, leaseId, this.leaseTtlMs);
      if (result.renewed) {
        this.metrics?.incLeaseRenewal('renewed');
        return;
      }
      // lost：租约 field 已过期或消失（如 Redis 故障切换丢键）。
      this.metrics?.incLeaseRenewal('lost');
      this.logger?.warn(
        { identityId, leaseId },
        'dispatch lease lost; renewal stopped for this round'
      );
      clearInterval(timer);
    } catch (error) {
      // failed：Redis 命令异常；下一节拍重试，不中断回合、不自杀定时器。
      this.metrics?.incLeaseRenewal('failed');
      this.logger?.warn(
        { err: error, identityId, leaseId },
        'dispatch lease renewal failed; will retry next tick'
      );
    }
  }

  /**
   * 粘滞命中续期（D4）：resolveBinding 得到非空绑定且未判悬空时调用一次，受
   * SCHEDULING_STICKY_RENEW_ENABLED 控制。best-effort：失败只计
   * jupiter_sticky_renewals_total{result='failed'} 与 warn，不改变选号、不抛进主链路；
   * 成功计 {result='renewed'}。续期不修改 binding、不推进 generation、不写事件。
   */
  private async renewStickyOnHit(session: SchedulingSessionKey): Promise<void> {
    if (!this.stickyRenewEnabled) return;
    try {
      await this.sticky.touch(session);
      this.metrics?.incStickyRenewal('renewed');
    } catch (error) {
      this.metrics?.incStickyRenewal('failed');
      this.logger?.warn({ err: error }, 'sticky binding renewal failed; dispatch continues');
    }
  }

  // ---- 派发与竞速 ----

  /**
   * 发起 agent 派发并与本地超时竞速。
   * 返回 agent 结果；本地超时先到返回 null（调用方以 timedOut 收尾）。agent 抛契约外
   * 异常不向上传播，包装成 upstream_error 结果兜底（只释放租约、不迁移状态，与上游
   * 错误同路径）。
   */
  private async runAgentRound(
    req: DispatchRoundRequest,
    identityId: string,
    upstreamSessionId: string | null,
    leaseId: string,
    targetBaseUrl?: string
  ): Promise<SeatDispatchResult | null> {
    const dispatchPromise = this.agent.dispatch({
      identityId,
      targetBaseUrl,
      model: req.model,
      correlationId: req.correlationId,
      attemptId: req.attemptId,
      upstreamSessionId,
      sessionKey: req.session.sessionDigest,
      signal: req.signal,
      messages: req.messages,
      stream: req.stream,
      streamOptions: req.streamOptions,
      sink: req.sink,
    });
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        reject(new Error(`dispatch round timed out after ${req.timeoutMs}ms (attempt ${req.attemptId})`));
      }, req.timeoutMs);
    });
    try {
      return await Promise.race([dispatchPromise, timeoutPromise]);
    } catch (raceError) {
      // 竞速负者可能稍后再 reject（agent 契约外异常）：挂上 no-op catch 防未处理拒绝。
      dispatchPromise.catch(() => undefined);
      if (timedOut) return null;
      // 非超时的异常只可能来自 agent 本身：契约外抛错按 upstream_error 兜底。
      return {
        ok: false,
        outcome: 'upstream_error',
        retryable: false,
        errorClass: `agent_threw:${raceError instanceof Error ? raceError.name : typeof raceError}`,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  /** 按 agent 结果收尾：释放租约、状态迁移、绑定落库与事件，产出终态。 */
  private async settleRound(
    req: DispatchRoundRequest,
    ctx: {
      identityId: string;
      leaseId: string;
      binding: StickyBinding | null;
      rebindReason: string | undefined;
      /** agent 结果；null = 本地超时先到（runAgentRound 的竞速结论）。 */
      result: SeatDispatchResult | null;
      /** 定向派发目标基址（add-pool-multinode 2.3）：cancel 必须命中同一属主。 */
      targetBaseUrl?: string;
    }
  ): Promise<DispatchOutcome> {
    const { identityId, leaseId, binding, rebindReason, result, targetBaseUrl } = ctx;

    // 本地超时：不等 agent 结论，cancel（对已结束引用是 no-op）后照超时路径收尾。
    if (result === null) {
      await this.agent.cancel(req.attemptId, targetBaseUrl);
      return this.finishCancelledOrTimeout(req, identityId, leaseId, 'timeout');
    }

    if (result.ok) {
      await this.store.releaseInflightLease(identityId, leaseId);
      await this.casTransition(
        identityId,
        (current) => this.warmIdleEntry(current),
        (current) => this.abandonReleaseOnFaultState(current)
      );
      // 收尾事件先于绑定落库（M1）：事件记录的「回合完成、租约已释放」在此时已是事实，
      // 不该被绑定写失败连带丢掉——bind 抛错时调用方拿到显式错误，审计与租约台账不缺页。
      // 绑定只在完成回合落库：首派记 first_dispatch（无事件）；重绑定 reason=排除原因
      // （sticky_rebind 事件由 StickyManager.bind 记录）。粘滞命中不重写绑定——bind 会把
      // 替换记成重绑定事件，污染台账。
      await this.appendFinished(req, identityId, 'completed', { leaseId });
      const finalOutcome: DispatchOutcome = {
        status: 'completed',
        identityId,
        // 上游未回传会话标识（null）时该字段缺省：粘滞绑定以 null 落库，连续性靠 session_key 确定性派生。
        ...(result.upstreamSessionId !== null ? { upstreamSessionId: result.upstreamSessionId } : {}),
      };
      if (binding === null) {
        await this.sticky.bind(req.session, identityId, result.upstreamSessionId, {
          reason: FIRST_DISPATCH_BIND_REASON,
          correlationId: req.correlationId,
          callerId: req.callerId,
        });
      } else if (rebindReason !== undefined) {
        await this.sticky.bind(req.session, identityId, result.upstreamSessionId, {
          reason: rebindReason,
          correlationId: req.correlationId,
          callerId: req.callerId,
        });
        finalOutcome.rebindReason = rebindReason;
      }
      return finalOutcome;
    }

    if (result.outcome === 'client_cancelled') {
      // brief：取消路径也 cancel agent——对 agent 已自行结论的引用是 no-op，不做二次区分。
      await this.agent.cancel(req.attemptId, targetBaseUrl);
      return this.finishCancelledOrTimeout(req, identityId, leaseId, 'cancelled');
    }
    if (result.outcome === 'timeout') {
      await this.agent.cancel(req.attemptId, targetBaseUrl);
      return this.finishCancelledOrTimeout(req, identityId, leaseId, 'timeout');
    }

    // upstream_error：释放租约 + 记事件，不换号；CAS 回 warm_idle（与取消/超时同款
    // RELEASE_BLOCKING_STATES 守卫，故障处置态不被盲写回）——否则 server_5xx/未知
    // 429/model_deny_403 等无状态迁移的失败类让身份停在 busy，Pod 排空的 busy 判据
    // 随之永远等不到 completed（评审 P1）。身份级故障处置（429/403 分类）经装配的
    // onUpstreamError 回调（FaultHandler 接线点）在此之后执行——状态先回 warm_idle、
    // 处置再按自身语义迁移；租约与台账收尾不因处置抛错而缺页。缺省（未装配回调）
    // 维持旧行为：只释放不处置。
    await this.store.releaseInflightLease(identityId, leaseId);
    await this.appendFinished(req, identityId, 'upstream_error', {
      leaseId,
      errorClass: result.errorClass,
      httpStatus: result.httpStatus,
    });
    await this.casTransition(
      identityId,
      (current) => this.warmIdleEntry(current),
      (current) => this.abandonReleaseOnFaultState(current)
    );
    if (this.onUpstreamError !== undefined) {
      await this.onUpstreamError({
        identityId,
        httpStatus: result.httpStatus,
        errorClass: result.errorClass,
        message: result.message,
        model: req.model,
        correlationId: req.correlationId,
        ...(result.upstreamResetTimeMs !== undefined
          ? { upstreamResetTimeMs: result.upstreamResetTimeMs }
          : {}),
      });
    }
    return {
      status: 'upstream_error',
      identityId,
      ...(result.errorClass !== undefined ? { errorClass: result.errorClass } : {}),
      ...(result.httpStatus !== undefined ? { httpStatus: result.httpStatus } : {}),
      ...(result.message !== undefined ? { upstreamMessage: result.message } : {}),
    };
  }

  /** 取消/超时共同收尾：cancel 已在调用方做过，这里释放租约、CAS 回 warm_idle、记事件。 */
  private async finishCancelledOrTimeout(
    req: DispatchRoundRequest,
    identityId: string,
    leaseId: string,
    status: 'cancelled' | 'timeout'
  ): Promise<DispatchOutcome> {
    await this.store.releaseInflightLease(identityId, leaseId);
    await this.casTransition(
      identityId,
      (current) => this.warmIdleEntry(current),
      (current) => this.abandonReleaseOnFaultState(current)
    );
    await this.appendFinished(req, identityId, status, { leaseId });
    return { status, identityId };
  }

  // ---- 无可用身份（2.4：拒绝必须发生在调用 agent 之前） ----

  /**
   * 记 `dispatch_unavailable` 事件并抛 SchedulingUnavailableError。
   * retryAfterSeconds = 全池最早冷却截止剩余秒（ceil），拿不到任何截止兜底 30s。
   * binding 拒绝详情可选：粘滞裁决拒绝（白名单外排除/悬空绑定）时带上被拒的绑定身份与
   * 原因（悬空绑定 reason 记哨兵 binding_dangling），落进事件 details 供审计。
   */
  private async rejectUnavailable(
    req: DispatchRoundRequest,
    excluded: CandidateExclusion[],
    stage: 'selection' | 'occupancy',
    binding?: { identityId: string; reason: string }
  ): Promise<never> {
    const retryAfterSeconds = await this.computeRetryAfterSeconds(excluded);
    await this.events.append({
      callerId: req.callerId,
      kind: 'dispatch_unavailable',
      reason: 'no_available_identity',
      correlationId: req.correlationId,
      details: {
        model: req.model,
        stage,
        retryAfterSeconds,
        exclusions: excluded,
        ...(binding === undefined
          ? {}
          : { bindingIdentityId: binding.identityId, bindingExclusionReason: binding.reason }),
      },
    });
    throw new SchedulingUnavailableError(
      `no available identity for model ${req.model} (excluded ${excluded.length})`,
      retryAfterSeconds
    );
  }

  /** 逐个被排除身份收集未来冷却截止（PG cooldownUntil + rate429 冷却），取最早剩余秒。 */
  private async computeRetryAfterSeconds(excluded: CandidateExclusion[]): Promise<number> {
    const now = nowMs();
    let earliestDeadlineMs: number | null = null;
    for (const { identityId } of excluded) {
      for (const deadlineMs of await this.cooldownDeadlines(identityId, now)) {
        if (deadlineMs > now && (earliestDeadlineMs === null || deadlineMs < earliestDeadlineMs)) {
          earliestDeadlineMs = deadlineMs;
        }
      }
    }
    if (earliestDeadlineMs === null) return DEFAULT_RETRY_AFTER_SECONDS;
    // 向上取整：绝不建议早于真实截止的重试时刻；剩余不足 1 秒时也给 1 秒。
    return Math.max(1, Math.ceil((earliestDeadlineMs - now) / 1000));
  }

  /** 单个身份的两处截止来源：PG 权威 cooldownUntil 与 Redis rate429 冷却截止。 */
  private async cooldownDeadlines(identityId: string, now: number): Promise<number[]> {
    const [record, rate429] = await Promise.all([
      this.identities.findById(identityId),
      this.store.getRate429(identityId, now),
    ]);
    const deadlines: number[] = [];
    if (record !== null && record.cooldownUntil !== null) {
      deadlines.push(record.cooldownUntil.getTime());
    }
    if (rate429.cooldownUntilMs !== null) deadlines.push(rate429.cooldownUntilMs);
    return deadlines;
  }

  // ---- 状态迁移（CAS 有界重试，失败放弃迁移不阻断派发） ----

  /**
   * 有界 CAS 状态迁移：getState 读现值 → 以其 generation 为期望代次 CAS 写 next。
   * CAS false（并发方动过）重读重试 ≤ CAS_RETRY_ROUNDS 轮，仍失败放弃本次迁移并返回
   * false——租约已持有的占用不受影响，照常释放；不抛错（状态迁移是尽力而为的伴生动作）。
   * abandonWhen 可选：每轮读到现值后先做放弃判定，命中即放弃本次迁移——释放路径用它
   * 挡住「重读重试追上并发故障处置写入、把处置态盲写回 warm_idle」的竞态（I1）。
   */
  private async casTransition(
    identityId: string,
    next: (current: IdentityStateEntry | null) => Omit<IdentityStateEntry, 'generation' | 'updatedAtMs'>,
    abandonWhen?: (current: IdentityStateEntry | null) => boolean
  ): Promise<boolean> {
    for (let round = 0; round <= CAS_RETRY_ROUNDS; round += 1) {
      const current = await this.store.getState(identityId);
      if (abandonWhen?.(current)) return false;
      const entry: IdentityStateEntry = {
        ...next(current),
        generation: (current?.generation ?? 0) + 1,
        updatedAtMs: nowMs(),
      };
      if (await this.store.compareAndSetState(identityId, current?.generation ?? 0, entry)) {
        return true;
      }
    }
    return false;
  }

  /** 释放路径守卫：现值已是故障处置态（frozen/cooldown/rate_limited）时放弃回迁 warm_idle。 */
  private abandonReleaseOnFaultState(current: IdentityStateEntry | null): boolean {
    return current !== null && RELEASE_BLOCKING_STATES.has(current.state);
  }

  /**
   * busy 条目：pod 写执行属主 Pod（tasks 2.1/design D4——多节点下 state.pod 必须能被
   * scope=pod 排空与亲和路由命中，写 router 副本名永远匹配不到）。ownerPod 为 null
   * （单节点回退或 resolver 未注入/返回 null）保持既有 router podId 语义。
   */
  private busyEntry(ownerPod: string | null): Omit<IdentityStateEntry, 'generation' | 'updatedAtMs'> {
    return { state: 'busy', pod: ownerPod ?? this.podId };
  }

  /** warm_idle 条目：pod 沿用现值（busy 由本实例写入时即本实例），无现值留空。 */
  private warmIdleEntry(
    current: IdentityStateEntry | null
  ): Omit<IdentityStateEntry, 'generation' | 'updatedAtMs'> {
    return { state: 'warm_idle', pod: current?.pod ?? null };
  }

  // ---- 收尾事件 ----

  /** 记 `dispatch_finished`：details 必带 outcome，另附 leaseId 与失败时的分类信息。 */
  private async appendFinished(
    req: DispatchRoundRequest,
    identityId: string,
    outcome: DispatchStatus,
    extras: { leaseId: string; errorClass?: string; httpStatus?: number }
  ): Promise<void> {
    const details: Record<string, unknown> = { outcome, leaseId: extras.leaseId };
    if (extras.errorClass !== undefined) details.errorClass = extras.errorClass;
    if (extras.httpStatus !== undefined) details.httpStatus = extras.httpStatus;
    await this.events.append({
      identityId,
      callerId: req.callerId,
      kind: 'dispatch_finished',
      correlationId: req.correlationId,
      details,
    });
  }
}
