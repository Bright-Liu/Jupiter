/**
 * GE OAuth 刷新令牌 provider（add-ge-credential-refresh tasks 2.1/2.2/2.3）。
 *
 * 实现 `CredentialProvider` 端口（src/upstream/credentials.ts），三路线中立：
 * 消费的都是 client_id、client_secret、refresh_token 三值加标准 token 端点。
 * 行为契约见 openspec/changes/add-ge-credential-refresh/specs（到期前主动刷新、
 * 并发单飞、退避、invalid_grant 失效态、轮换回写、吊销 fail-closed）。
 *
 * 纪律：
 * - 凭据（access/refresh token、client_secret）只驻留进程内存与注入的读取闭包，
 *   不进日志、指标、事件（事件经 contracts schema 校验，禁存字段被拒）；
 * - token 请求走注入 fetchImpl（生产=全局 fetch），出海复用 NODE_USE_ENV_PROXY
 *   的集群内代理装配（侦察 2026-12-29：仓库无 undici ProxyAgent，代理是部署层 env）；
 * - 单飞：并发 getBearerToken 共享同一刷新 Promise，token 端点只收一次请求；
 * - 旧 access token 未过期时失败不换道：继续返回旧值，过期后 fail-closed。
 */

import { credentialLifecycleEventSchema } from '@jupiter/contracts';
import type {
  CredentialLifecycleEvent,
  GeCredentialLifecycleAction,
  GeCredentialRefreshResult,
  GeCredentialState,
} from '@jupiter/contracts';

import { AdapterError } from '../errors.js';
import { MissingCredentialError } from './credentials.js';
import type { CredentialFiles } from './credential-files.js';

export type { GeCredentialState, GeCredentialRefreshResult, CredentialLifecycleEvent };

/** 事件出口：provider 发出的对象已过 contracts schema 校验。 */
export type GeCredentialEventSink = (event: CredentialLifecycleEvent) => void;

/** 指标出口：server/oauth-metrics.ts 提供实现，测试用记录桩。 */
export interface GeCredentialMetricsSink {
  recordRefresh(result: GeCredentialRefreshResult): void;
  recordState(state: GeCredentialState): void;
  recordExpiresInSeconds(seconds: number): void;
  recordConsecutiveFailures(count: number): void;
}

/** 刷新锁（Redis 跨副本互斥，src/upstream/refresh-lock.ts）。 */
export interface RefreshLock {
  /** 'acquired'=持锁；'busy'=他副本持锁。Redis 故障抛 RefreshLockError（调用方降级放行）。 */
  acquire(): Promise<'acquired' | 'busy'>;
  /** 释放本人持有的锁；未持锁时调用为 no-op。 */
  release(): Promise<void>;
}

/**
 * Secret 回写端口（tasks 2.4）：Kubernetes 实现见 src/upstream/k8s-secret-store.ts。
 * compareAndUpdateRefreshToken 乐观并发：Secret 当前值不是 oldToken 时绝不覆盖
 * （别人已写入新值或第三方改动），返回 'unchanged' 让调用方保持内存新值。
 */
export interface CredentialStore {
  compareAndUpdateRefreshToken(
    oldToken: string,
    newToken: string,
    annotations: Readonly<Record<string, string>>,
  ): Promise<'updated' | 'unchanged'>;
}

/** 非密状态快照：健康输出与诊断用，绝不含令牌。 */
export interface GeCredentialStatus {
  state: GeCredentialState;
  /** 当前 access token 剩余秒数；无令牌为 null。 */
  expiresInSeconds: number | null;
  consecutiveFailures: number;
}

export interface OAuthRefreshProviderDeps {
  /** 到期检查、退避与缓存判定都经它取时，测试注入假钟。 */
  now: () => number;
  /** 一次性凭据读取闭包（通常是 CredentialFileStore.read 的绑定）。 */
  readCredentials: (options?: { bypassTtl?: boolean }) => Promise<CredentialFiles | null>;
  fetchImpl: (input: string, init?: RequestInit) => Promise<Response>;
  tokenUrl: string;
  refreshSkewSeconds: number;
  refreshTimeoutMs: number;
  backoffBaseMs: number;
  backoffMaxMs: number;
  invalidGrantRetryMs: number;
  /** 轮换回写器；null=只读刷新（回写开关关闭或无 RBAC）。 */
  writer: CredentialStore | null;
  lock: RefreshLock | null;
  events: GeCredentialEventSink | null;
  metrics: GeCredentialMetricsSink | null;
  identityId: string;
  secretRef: { namespace: string; name: string };
  /** 非密告警日志出口（msg 已由调用方脱敏）。 */
  logWarn?: (message: string) => void;
  /** 伪随机源，退避抖动 [0,1)。缺省 Math.random。 */
  random?: () => number;
  /** 定时器注入缝：返回取消函数。缺省 setTimeout+unref。测试可手工触发。 */
  scheduleAt?: (delayMs: number, fn: () => void) => () => void;
  /** attempt_id 生成（contracts att_<uuid> 形态）。缺省 crypto.randomUUID。 */
  newAttemptId?: () => string;
  /**
   * 未持锁副本等待持锁副本的最大毫秒（design D4「短暂等待」），缺省 2000。
   * 超时后按只读刷新继续（写权限仍由 resourceVersion CAS 兜底）。
   */
  lockWaitMs?: number;
  /** 主动刷新定时器开关；测试与特殊部署可关（请求驱动兜底仍在）。缺省 true。 */
  proactiveTimer?: boolean;
}

/** 刷新在途且旧令牌已过期时抛出：对外 503，errorClass 与凭据缺失同族。 */
class RefreshUnavailableError extends AdapterError {
  override readonly errorClass: string = 'credential_refresh_unavailable';

  override readonly retryable: boolean = true;

  constructor(detail: string) {
    super({ kind: 'upstream_unavailable', detail });
    this.name = 'RefreshUnavailableError';
  }
}

/** token 端点响应的解析结果。 */
interface TokenResponse {
  accessToken: string;
  expiresIn: number;
  refreshToken: string | null;
}

/** Google 标准 error 码提取：错误体只取 error 字段，其余一律不落日志。 */
async function extractGoogleError(response: Response): Promise<string | null> {
  try {
    const body: unknown = await response.json();
    if (typeof body !== 'object' || body === null) return null;
    const error = (body as Record<string, unknown>)['error'];
    return typeof error === 'string' && error.length > 0 ? error : null;
  } catch {
    return null;
  }
}

const STATE_VALUES: readonly GeCredentialState[] = [
  'unconfigured',
  'cold',
  'active',
  'refreshing',
  'refresh_failing',
  'invalid_grant',
  'revoked_local',
];

const DEFAULT_LOCK_WAIT_MS = 2_000;
const LOCK_WAIT_POLL_MS = 200;

export class OAuthRefreshTokenProvider {
  private readonly deps: OAuthRefreshProviderDeps;
  private readonly lockWaitMs: number;
  private readonly proactiveTimer: boolean;

  private state: GeCredentialState = 'unconfigured';
  private accessToken: string | null = null;
  /** 当前 refresh_token（内存权威值，轮换后立即更新）。 */
  private refreshToken: string | null = null;
  /** 最近一次本地轮换时刻：区分「卷同步滞后」与「重新授权灌新值」。 */
  private lastRotationAt = Number.NEGATIVE_INFINITY;
  private expiresAt = Number.NEGATIVE_INFINITY;
  private consecutiveFailures = 0;
  /** 曾经加载过凭据：此后文件消失=吊销（fail-closed），而不是「未配置」。 */
  private activated = false;

  private refreshInFlight: Promise<void> | null = null;
  private nextAttemptAt = Number.NEGATIVE_INFINITY;
  private cancelProactive: (() => void) | null = null;
  private cancelWritebackRetry: (() => void) | null = null;
  private writebackFailures = 0;
  private pendingWriteback: { oldToken: string; newToken: string } | null = null;
  private closed = false;

  constructor(deps: OAuthRefreshProviderDeps) {
    this.deps = deps;
    this.lockWaitMs = deps.lockWaitMs ?? DEFAULT_LOCK_WAIT_MS;
    this.proactiveTimer = deps.proactiveTimer ?? true;
  }

  /** 端口实现：见类头注释。并发调用共享单飞；失效/未配置 fail-closed。 */
  async getBearerToken(): Promise<string> {
    if (this.state === 'revoked_local') {
      // 吊销态每次调用先重读文件：重新授权灌入新凭据后可恢复，无需重启。
      const revived = await this.deps.readCredentials({ bypassTtl: true });
      if (revived !== null) {
        this.transition('cold');
        this.refreshToken = revived.refreshToken;
        this.activated = true;
      } else {
        throw new MissingCredentialError('ge oauth credentials revoked locally');
      }
    }

    const now = this.deps.now();
    if (this.accessToken !== null && now < this.expiresAt - this.deps.refreshSkewSeconds * 1000) {
      return this.accessToken;
    }
    await this.ensureFresh();
    // 临期/过期才走到这：硬过期或无令牌（含退避窗口内拒绝过早重试）一律 fail-closed，
    // 绝不返回已过有效期的令牌，也不发无凭证请求。
    if (this.accessToken === null || this.deps.now() >= this.expiresAt) {
      throw this.failureError();
    }
    return this.accessToken;
  }

  /** 非密状态快照（健康输出用）。 */
  status(): GeCredentialStatus {
    const expiresInSeconds =
      this.accessToken === null ? null : Math.max(0, Math.round((this.expiresAt - this.deps.now()) / 1000));
    return { state: this.state, expiresInSeconds, consecutiveFailures: this.consecutiveFailures };
  }

  /** 优雅停机：撤销定时器。在途刷新等待自然结束（有超时上限）。 */
  close(): void {
    this.closed = true;
    this.cancelProactive?.();
    this.cancelProactive = null;
    this.cancelWritebackRetry?.();
    this.cancelWritebackRetry = null;
  }

  /** 测试与停机前检查用：是否有已调度的待触发定时器。 */
  hasScheduledTimers(): boolean {
    return this.cancelProactive !== null || this.cancelWritebackRetry !== null;
  }

  private transition(next: GeCredentialState): void {
    if (!STATE_VALUES.includes(next)) {
      throw new Error(`未知凭据状态：${next}`);
    }
    this.state = next;
    this.deps.metrics?.recordState(next);
  }

  private emit(
    action: GeCredentialLifecycleAction,
    fields: {
      state: GeCredentialState;
      reasonCode?: string;
      attemptId?: string;
    },
  ): void {
    if (this.deps.events === null) return;
    const candidate: CredentialLifecycleEvent = {
      action,
      identity_id: this.deps.identityId,
      secret_ref: { ...this.deps.secretRef },
      state: fields.state,
      ...(fields.reasonCode !== undefined ? { reason_code: fields.reasonCode } : {}),
      ...(fields.attemptId !== undefined ? { attempt_id: fields.attemptId } : {}),
      occurred_at: new Date(this.deps.now()).toISOString(),
    };
    const parsed = credentialLifecycleEventSchema.safeParse(candidate);
    if (!parsed.success) {
      // 契约拒绝说明实现私造了未登记名称或字段：这是代码缺陷，日志点名但不泄值。
      this.deps.logWarn?.(`ge credential event rejected by contracts schema: ${action}`);
      return;
    }
    this.deps.events(parsed.data);
  }

  private failureError(): AdapterError {
    if (this.state === 'revoked_local') {
      return new MissingCredentialError('ge oauth credentials revoked locally');
    }
    if (this.state === 'unconfigured') {
      return new MissingCredentialError();
    }
    if (this.state === 'invalid_grant') {
      return new RefreshUnavailableError('ge oauth credentials invalid_grant; reauthorization required');
    }
    return new RefreshUnavailableError('ge oauth token refresh failing; serving fail-closed');
  }

  /**
   * 失败路径的到期 gauge：按 expiresAt-now 写真实剩余秒数（下限 0）。
   * 此前 gauge 只在刷新成功时写「声称有效期」，刷新失败叠加令牌硬过期时
   * 仍显示 ~3600，「expires_in < N」类告警永不触发（2026-12-29 评审修复）。
   */
  private recordRemainingExpiresInSeconds(): void {
    const remainingMs = this.expiresAt - this.deps.now();
    this.deps.metrics?.recordExpiresInSeconds(Math.max(0, Math.round(remainingMs / 1000)));
  }

  /** 确保令牌新鲜：检查退避窗口 → 单飞刷新。失败时旧令牌可用则静默，否则上抛。 */
  private async ensureFresh(): Promise<void> {
    const now = this.deps.now();
    if (now < this.nextAttemptAt) {
      // 退避/慢探测窗口内：不打端点。旧令牌未过期直接用；过期则上抛。
      return;
    }
    if (this.refreshInFlight !== null) {
      return this.refreshInFlight;
    }
    this.refreshInFlight = this.runRefreshCycle().finally(() => {
      this.refreshInFlight = null;
    });
    return this.refreshInFlight;
  }

  /** 单次刷新周期：锁 → 读凭据 → 请求 → 分类 → 内存/回写 → 指标事件定时器。 */
  private async runRefreshCycle(): Promise<void> {
    if (this.closed) return;
    const attemptId = this.deps.newAttemptId?.() ?? defaultAttemptId();
    this.transition('refreshing');

    if (this.deps.lock !== null) {
      let lockState: 'acquired' | 'busy';
      try {
        lockState = await this.deps.lock.acquire();
      } catch {
        // Redis 故障降级放行：回写侧仍有 resourceVersion CAS 兜底，不因锁失败而拒服务。
        this.deps.logWarn?.('ge refresh lock unavailable; proceeding without cross-replica lock');
        lockState = 'acquired';
      }
      if (lockState === 'busy') {
        await this.waitForHolder();
        if (this.closed) return;
        if (this.deps.lock !== null) {
          // 等待期满未等到接管锁：本次以只读刷新继续（不回写轮换值），
          // 避免与持锁副本的回写竞争。
          await this.runRefreshAttempt(attemptId, { suppressWriteback: true });
          return;
        }
      }
    }

    await this.runRefreshAttempt(attemptId, { suppressWriteback: false });
    if (this.deps.lock !== null) {
      try {
        await this.deps.lock.release();
      } catch {
        this.deps.logWarn?.('ge refresh lock release failed; lock expires by TTL');
      }
    }
  }

  /**
   * 非持锁副本等待：短轮询重读凭据（bypass TTL），持锁副本的轮换值经卷同步落地后
   * 本副本即改用新 refresh_token，满足「非持锁副本不与持锁副本并发用同一
   * refresh_token 刷新」的可测不变量。超时未等到新值则放行只读刷新（接管窗口）。
   */
  private async waitForHolder(): Promise<void> {
    const deadline = this.deps.now() + this.lockWaitMs;
    while (this.deps.now() < deadline && !this.closed) {
      await sleep(Math.min(LOCK_WAIT_POLL_MS, Math.max(1, deadline - this.deps.now())));
      if (this.closed) return;
      const fresh = await this.deps.readCredentials({ bypassTtl: true });
      if (fresh !== null && (this.refreshToken === null || fresh.refreshToken !== this.refreshToken)) {
        // 卷里出现了新 refresh_token（或本副本尚无内存值）：换用后再刷新。
        this.refreshToken = fresh.refreshToken;
        this.activated = true;
        if (this.state === 'unconfigured') this.transition('cold');
        return;
      }
    }
  }

  /** 卷同步滞后的宽限窗：本地轮换后这段时间内磁盘旧值不代表重新授权。 */
  private static readonly ROTATION_GRACE_MS = 300_000;

  private selectRefreshToken(creds: CredentialFiles): string {
    if (this.refreshToken === null) return creds.refreshToken;
    if (creds.refreshToken === this.refreshToken) return this.refreshToken;
    if (this.deps.now() - this.lastRotationAt < OAuthRefreshTokenProvider.ROTATION_GRACE_MS) {
      this.deps.logWarn?.('credential file lags behind in-memory rotated refresh_token; keeping memory value');
      return this.refreshToken;
    }
    this.deps.logWarn?.('credential file refresh_token differs from memory; adopting file value (reauthorization)');
    return creds.refreshToken;
  }

  private async runRefreshAttempt(
    attemptId: string,
    options: { suppressWriteback: boolean },
  ): Promise<void> {
    const creds = await this.deps.readCredentials();
    if (creds === null) {
      this.handleCredentialsGone();
      return;
    }
    this.activated = true;
    // refresh_token 采纳顺序：内存值优先；磁盘与内存不一致时区分两种情形——
    // 最近本地轮换过（回写已成功但 kubelet 卷同步滞后）→ 信内存，防止回退到
    // 已被 Google 失效的旧值；否则视为重新授权灌入的新值 → 采纳磁盘值。
    const effectiveRefresh = this.selectRefreshToken(creds);
    const effectiveClient = creds;
    this.refreshToken = effectiveRefresh;
    if (this.state === 'unconfigured' || this.state === 'cold') {
      this.transition('cold');
    }

    let response: Response;
    try {
      response = await this.deps.fetchImpl(this.deps.tokenUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          client_id: effectiveClient.clientId,
          client_secret: effectiveClient.clientSecret,
          refresh_token: effectiveRefresh,
        }).toString(),
        signal: AbortSignal.timeout(this.deps.refreshTimeoutMs),
        redirect: 'error',
      });
    } catch (error: unknown) {
      this.handleRetryableFailure(isAbortLike(error) ? 'timeout' : 'network', attemptId);
      return;
    }

    if (!response.ok) {
      // 错误体只取 Google 标准 error 字段分类；error_description 与其余字段不落日志。
      const googleError = await extractGoogleError(response);
      this.handleHttpFailure(response.status, googleError, attemptId);
      return;
    }

    let parsed: TokenResponse;
    try {
      parsed = parseTokenResponse(await response.json());
    } catch {
      // 200 但响应体不合契约：按可重试失败退避（result=network，reason_code
      // invalid_response）；旧令牌未过期继续服务。
      this.handleRetryableFailure('network', attemptId);
      return;
    }

    this.applySuccess(parsed, creds, effectiveRefresh, options.suppressWriteback);
  }

  /** 成功路径：内存更新 →（轮换时）回写 → 指标/事件/定时器。 */
  private applySuccess(
    parsed: TokenResponse,
    creds: CredentialFiles,
    usedRefreshToken: string,
    suppressWriteback: boolean,
  ): void {
    const nextRefreshToken = parsed.refreshToken;
    const rotated = nextRefreshToken !== null && nextRefreshToken !== usedRefreshToken;
    // 先更新内存（design D5：当前 Pod 立即获得最新态），回写失败也不回滚内存。
    this.accessToken = parsed.accessToken;
    this.expiresAt = this.deps.now() + parsed.expiresIn * 1000;
    if (rotated && nextRefreshToken !== null) {
      this.refreshToken = nextRefreshToken;
      this.lastRotationAt = this.deps.now();
    }
    this.consecutiveFailures = 0;
    this.nextAttemptAt = Number.NEGATIVE_INFINITY;
    this.transition('active');
    this.deps.metrics?.recordRefresh('success');
    this.deps.metrics?.recordExpiresInSeconds(parsed.expiresIn);
    this.deps.metrics?.recordConsecutiveFailures(0);
    this.emit('refresh_succeeded', { state: 'active' });

    if (rotated && nextRefreshToken !== null) {
      if (suppressWriteback || this.deps.writer === null) {
        // 只读刷新模式拿到轮换值：内存已用新值，持久化交给持锁副本或下次持锁刷新。
        this.deps.logWarn?.('refresh_token rotated under read-only refresh; persistence deferred');
      } else {
        void this.persistRotation(this.deps.writer, creds.refreshToken, nextRefreshToken);
      }
    }
    this.armProactiveTimer(parsed.expiresIn);
  }

  /** 回写（异步不阻塞令牌服务）：失败保留旧值语义由 store 保证，重试退避。 */
  private async persistRotation(
    writer: CredentialStore,
    oldToken: string,
    newToken: string,
  ): Promise<void> {
    this.pendingWriteback = { oldToken, newToken };
    try {
      const result = await writer.compareAndUpdateRefreshToken(oldToken, newToken, {
        'jupiter/rotated-at': new Date(this.deps.now()).toISOString(),
        'jupiter/credential-status': 'active',
      });
      this.writebackFailures = 0;
      this.pendingWriteback = null;
      this.emit('token_rotated', { state: this.state });
      void result;
    } catch (error: unknown) {
      this.writebackFailures += 1;
      const reason = error instanceof SecretStoreFailure ? error.reason : 'unavailable';
      this.emit('rotation_persist_failed', {
        state: this.state,
        reasonCode: `rotation_persist_${reason}`,
      });
      this.deps.logWarn?.('refresh_token rotation persist failed; old secret value retained');
      this.scheduleWritebackRetry();
    }
  }

  /** 回写退避重试：指数进位封顶 + 抖动；成功路径里清零。 */
  private scheduleWritebackRetry(): void {
    if (this.closed) return;
    const base = this.deps.backoffBaseMs;
    const delay = jittered(
      Math.min(base * 2 ** Math.min(this.writebackFailures, 16), this.deps.backoffMaxMs),
      this.deps.random ?? Math.random,
    );
    this.cancelWritebackRetry?.();
    this.cancelWritebackRetry = this.schedule(delay, () => {
      this.cancelWritebackRetry = null;
      const pending = this.pendingWriteback;
      const writer = this.deps.writer;
      if (pending === null || writer === null) return;
      void this.persistRotation(writer, pending.oldToken, pending.newToken);
    });
  }

  /**
   * 非 2xx 分类（design D6 表）：
   * - 400/401 + error=invalid_grant → 失效态（慢探测，立即高优事件）；
   * - 400/401 + error=invalid_client → 配置类失效：结果单列 invalid_client，
   *   状态留在 refresh_failing（状态机七态无 config_error 位），但按慢探测间隔
   *   放行重试（不高频重试）。状态级区分是实现期裁决，runbook 排障口径不同
   *   （invalid_grant→重新授权，invalid_client→检查 client 凭据配置）；
   * - 400/401 其他错误码 → http_4xx 退避重试；
   * - 429 → http_429 退避；5xx → http_5xx 退避；其余 → http_4xx 退避。
   */
  private handleHttpFailure(status: number, googleError: string | null, attemptId: string): void {
    const isAuthRejection = status === 400 || status === 401;
    if (isAuthRejection && googleError === 'invalid_grant') {
      this.consecutiveFailures += 1;
      this.deps.metrics?.recordRefresh('invalid_grant');
      this.recordRemainingExpiresInSeconds();
      this.deps.metrics?.recordConsecutiveFailures(this.consecutiveFailures);
      this.nextAttemptAt = this.deps.now() + this.deps.invalidGrantRetryMs;
      this.transition('invalid_grant');
      this.emit('invalid_grant', { state: 'invalid_grant', reasonCode: 'invalid_grant', attemptId });
      this.armSlowProbeTimer();
      return;
    }
    if (isAuthRejection && googleError === 'invalid_client') {
      this.consecutiveFailures += 1;
      this.deps.metrics?.recordRefresh('invalid_client');
      this.recordRemainingExpiresInSeconds();
      this.deps.metrics?.recordConsecutiveFailures(this.consecutiveFailures);
      this.nextAttemptAt = this.deps.now() + this.deps.invalidGrantRetryMs;
      this.transition('refresh_failing');
      this.emit('refresh_failed', { state: 'refresh_failing', reasonCode: 'invalid_client', attemptId });
      this.armSlowProbeTimer();
      return;
    }
    if (status === 429) {
      this.handleRetryableFailure('http_429', attemptId);
      return;
    }
    if (status >= 500) {
      this.handleRetryableFailure('http_5xx', attemptId);
      return;
    }
    this.handleRetryableFailure('http_4xx', attemptId);
  }

  private handleRetryableFailure(result: GeCredentialRefreshResult, attemptId: string): void {
    this.consecutiveFailures += 1;
    this.deps.metrics?.recordRefresh(result);
    this.recordRemainingExpiresInSeconds();
    this.deps.metrics?.recordConsecutiveFailures(this.consecutiveFailures);
    const delay = jittered(
      Math.min(
        this.deps.backoffBaseMs * 2 ** Math.min(this.consecutiveFailures - 1, 16),
        this.deps.backoffMaxMs,
      ),
      this.deps.random ?? Math.random,
    );
    this.nextAttemptAt = this.deps.now() + delay;
    this.transition('refresh_failing');
    this.emit('refresh_failed', {
      state: 'refresh_failing',
      reasonCode: result === 'network' ? 'network_error' : reasonCodeFor(result),
      attemptId,
    });
    // 定时器兜底：零流量时也按退避节奏重试（design D6）。
    this.scheduleProactiveAt(delay);
  }

  /** 凭据文件消失：曾激活过=吊销（擦内存 fail-closed），否则只是未配置。 */
  private handleCredentialsGone(): void {
    if (this.activated) {
      this.accessToken = null;
      this.refreshToken = null;
      this.expiresAt = Number.NEGATIVE_INFINITY;
      // 吊销后无令牌：到期 gauge 落 0，不留上次成功刷新的陈旧值。
      this.recordRemainingExpiresInSeconds();
      if (this.state !== 'revoked_local') {
        this.transition('revoked_local');
        this.emit('credential_revoked_local', { state: 'revoked_local', reasonCode: 'secret_deleted' });
      }
      return;
    }
    this.transition('unconfigured');
  }

  /** 主动刷新定时器：到期前提前量点触发（unref，纳入 shutdown.close）。 */
  private armProactiveTimer(expiresIn: number): void {
    if (!this.proactiveTimer || this.closed) return;
    const delay = Math.max(0, expiresIn * 1000 - this.deps.refreshSkewSeconds * 1000);
    this.scheduleProactiveAt(delay);
  }

  private armSlowProbeTimer(): void {
    if (!this.proactiveTimer || this.closed) return;
    this.scheduleProactiveAt(this.deps.invalidGrantRetryMs);
  }

  private scheduleProactiveAt(delay: number): void {
    this.cancelProactive?.();
    this.cancelProactive = this.schedule(delay, () => {
      this.cancelProactive = null;
      if (this.closed) return;
      if (this.deps.now() < this.nextAttemptAt) return;
      void this.ensureFresh().catch(() => {
        // 失败已在 runRefreshAttempt 内分类记录；定时循环由失败路径再排。
      });
    });
  }

  private schedule(delayMs: number, fn: () => void): () => void {
    if (this.deps.scheduleAt !== undefined) {
      return this.deps.scheduleAt(delayMs, fn);
    }
    const timer = setTimeout(fn, delayMs);
    timer.unref?.();
    return () => {
      clearTimeout(timer);
    };
  }
}

/** 非 provider 部分独立的小工具：store 失败分类（k8s-secret-store.ts 复用）。 */
export class SecretStoreFailure extends Error {
  readonly reason: string;

  constructor(reason: string, message: string) {
    super(message);
    this.name = 'SecretStoreFailure';
    this.reason = reason;
  }
}

function reasonCodeFor(result: GeCredentialRefreshResult): string {
  return `refresh_${result}`;
}

function jittered(delayMs: number, random: () => number): number {
  return Math.round(delayMs * (1 + random() * 0.1));
}

function isAbortLike(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError');
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function defaultAttemptId(): string {
  return `att_${crypto.randomUUID()}`;
}

/** 校验并裁剪 token 端点 200 响应；形状不合法抛错（调用方按可重试失败处理）。 */
function parseTokenResponse(body: unknown): TokenResponse {
  if (typeof body !== 'object' || body === null) {
    throw new Error('token response is not an object');
  }
  const record = body as Record<string, unknown>;
  const accessToken = record['access_token'];
  const expiresIn = record['expires_in'];
  const refreshToken = record['refresh_token'];
  if (typeof accessToken !== 'string' || accessToken.length === 0) {
    throw new Error('token response missing access_token');
  }
  if (typeof expiresIn !== 'number' || !Number.isFinite(expiresIn) || expiresIn <= 0) {
    throw new Error('token response missing expires_in');
  }
  return {
    accessToken,
    expiresIn,
    refreshToken: typeof refreshToken === 'string' && refreshToken.length > 0 ? refreshToken : null,
  };
}
