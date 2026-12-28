/**
 * 身份实例包装层（tasks.md 3.3）：一个坐席身份对应一个 IdentityInstance，持有一个
 * agy-shell 子进程（shell-process.ts），七态状态机（instance-state.ts）驱动生命周期。
 *
 * 职责边界：
 * - start()：verify 来源守卫（ledger 绑定事项 1：receiptPath/expectedSha256 至少其一，
 *   两者都没配 → StartConfigError，fail closed 到 unhealthy）→ 分配身份目录 →
 *   组装子进程 env（先过 sanitizeShellEnv 剔 AGY_STATE_DIR）→ spawnShellProcess
 *   （verify 必填，AGY_CLI_DISABLE_AUTO_UPDATE=1 由其强制注入，Task 7 语义不回退）。
 *   spawn 等待期间到达的 stop() 由 spawn 返回后的复查兜底：已 stopped/draining 则立即
 *   回收刚拉起的子进程，不赋值 #shell、不再转态（防进程泄漏竞态，修复轮 1）。
 * - 崩溃处理（spec「进程异常退出」）：非计划退出 → unhealthy + jupiter_agy_health_failures_total
 *   +1；restartOnCrash 开启时延迟 1s 后 unhealthy→starting 重新拉起（start() 自身失败
 *   不触发重启：sha/配置类失败是确定性的，重启只会打转）。
 * - busy 判定（澄清 2）：activeRounds 计数由 markBusy/markIdle 驱动，真实接线在
 *   Task 10 的回合转发；reaper 与 /healthz 轮询读取 active_rounds。
 * - stop()：强制停止（starting/ready/idle/unhealthy/draining 直停，busy 必须先 draining），
 *   SIGTERM→SIGKILL 升级语义由 shell-process.kill() 承担。
 *
 * 测试注入：deps.spawnShell / deps.fetchHealth / deps.now 供单测替换真实 spawn 与 HTTP。
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { allocateIdentityDir } from './identity-dirs.js';
import { createLogger, type Logger } from './logger.js';
import { metrics } from './metrics.js';
import { IllegalTransitionError, transition, type InstanceState } from './instance-state.js';
import { sanitizeShellEnv, spawnShellProcess, type ShellProcess, type SpawnShellProcessOptions } from './shell-process.js';
import type { SeatAgentConfig } from './config.js';

const execFileAsync = promisify(execFile);

/** agy-shell /healthz 返回面（Task 6 落地的字段 + harden-agy-runtime 2.2 的熔断字段）。 */
export interface ShellHealth {
  ok?: boolean;
  /** "ok" | "degraded"：显式降级标记（agy-shell D1：HTTP 恒 200，降级看本字段）。 */
  status?: string;
  /** ok===false 时的降级原因（channel_frozen / identity_cooldown）。 */
  degraded_reason?: string;
  identity_id?: string | null;
  active_rounds?: number;
  last_activity_at?: string | null;
  usage_missing_total?: number;
  persisted?: boolean;
}

/** 实例对外健康面（简报逐字：identityId/state/activeRounds/lastActivityAt/pid?）。 */
export interface InstanceHealth {
  identityId: string;
  state: InstanceState;
  activeRounds: number;
  lastActivityAt: string | null;
  pid?: number;
}

/**
 * 注册表与聚合消费的最小实例面（便于单测注入桩实例；可选成员为 reaper 观测/回收面与
 * Task 10 回合转发面）。shell 暴露成 {port} 结构而非完整 ShellProcess：server.ts 只需要
 * 端口拼转发 URL，桩实例不必伪造子进程句柄。
 */
export interface InstanceLike {
  readonly identityId: string;
  readonly state: InstanceState;
  health(): InstanceHealth;
  /** 当前 agy-shell 句柄的端口面（回合转发拼上游 URL 消费）；桩实例可不实现。 */
  readonly shell?: { readonly port: number };
  /** 健康轮询（reaper 空闲判定消费）；桩实例可不实现。 */
  pollHealth?(): Promise<ShellHealth | null>;
  /** RSS 字节采样（reaper 指标消费）；桩实例可不实现。 */
  sampleRssBytes?(): Promise<number | null>;
  /** 本次 start() 完成时刻（毫秒 epoch）；last_activity_at 为 null 时的空闲锚点回退。 */
  readonly startedAt?: number;
  /** reaper 降级标记：ready→idle（回收候选）；仅 reaper 调用，桩实例可不实现。 */
  markIdleCandidate?(): void;
  /** 强制停止（reaper 回收执行面）；桩实例可不实现。 */
  stop?(): Promise<void>;
  /** 回合开始计数（server.ts 转发前调用）：ready→busy、busy 累加；桩实例可不实现。 */
  markBusy?(): void;
  /** 回合结束计数（server.ts 转发结算后调用）：归零且 busy 时回 ready；桩实例可不实现。 */
  markIdle?(): void;
  /** 排空开始推态（busy→draining，drain 执行器消费）；桩实例可不实现。 */
  markDraining?(): void;
  /**
   * 缓存最近一次健康观测（#18，harden-agy-runtime 2.2；reaper tick 消费）。health 为
   * null（轮询失败）时实现必须保持旧缓存不翻转（spec「不凭猜测翻转状态」）。
   */
  recordHealthObservation?(health: ShellHealth | null): void;
  /**
   * 读熔断缓存（#18）：缓存 ok===false 时返回 {reason}，否则（ok/未知）undefined。
   * podHealth degraded 聚合与 rounds 熔断闸消费；桩实例可不实现。
   */
  healthDegraded?(): { reason: string } | undefined;
}

/** verify 来源未配置：start() 在任何 spawn 之前失败闭合。 */
export class StartConfigError extends Error {
  constructor() {
    super('身份启动被拒：AGY_AGENT_RECEIPT_PATH 与 AGY_AGENT_EXPECTED_SHA256 至少需配置其一（摘要校验无可比对来源）');
    this.name = 'StartConfigError';
  }
}

/** 存活态判定（podHealth degraded 聚合口径，与 reaper.isAliveState 同一集合）。 */
function isAliveLocalState(state: InstanceState): boolean {
  return state === 'starting' || state === 'ready' || state === 'busy' || state === 'idle' || state === 'draining';
}

export interface InstanceDeps {
  /** 缺省 spawnShellProcess；单测注入 fake。 */
  spawnShell?: (opts: SpawnShellProcessOptions) => Promise<ShellProcess>;
  /** 缺省 fetch 127.0.0.1:<port>/healthz；单测注入 canned 数据。 */
  fetchHealth?: (port: number) => Promise<ShellHealth>;
  /** 缺省 Date.now；reaper 空闲判定的时钟（预留注入，当前无测试消费）。 */
  now?: () => number;
  log?: Logger;
}

export interface IdentityInstanceOptions {
  identityId: string;
  config: SeatAgentConfig;
  deps?: InstanceDeps;
}

/** 崩溃重启前的延迟（毫秒）：给确定性失败留出可观测窗口，避免紧循环打转。 */
const RESTART_DELAY_MS = 1_000;
/** /healthz 轮询单次超时（毫秒）。 */
const HEALTH_POLL_TIMEOUT_MS = 1_000;

/** 缺省健康轮询：GET http://127.0.0.1:<port>/healthz。 */
async function defaultFetchHealth(port: number): Promise<ShellHealth> {
  const res = await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(HEALTH_POLL_TIMEOUT_MS) });
  if (!res.ok) {
    throw new Error(`agy-shell /healthz 返回 ${res.status}`);
  }
  return (await res.json()) as ShellHealth;
}

export class IdentityInstance implements InstanceLike {
  readonly identityId: string;
  #config: SeatAgentConfig;
  #deps: Required<Pick<InstanceDeps, 'spawnShell' | 'fetchHealth' | 'now'>> & { log: Logger };
  #state: InstanceState = 'starting';
  #activeRounds = 0;
  #shell: ShellProcess | undefined;
  #lastHealth: ShellHealth | undefined;
  /** 熔断缓存（#18）：最近一次健康观测的 ok 与失败原因（recordHealthObservation 写）。 */
  #healthOk: boolean | undefined;
  #healthReason: string | undefined;
  #lastHealthPollAt: number | undefined;
  #startedAtMs: number | undefined;
  #startPromise: Promise<void> | undefined;
  #restartTimer: NodeJS.Timeout | undefined;

  constructor(opts: IdentityInstanceOptions) {
    this.identityId = opts.identityId;
    this.#config = opts.config;
    const deps = opts.deps ?? {};
    this.#deps = {
      spawnShell: deps.spawnShell ?? spawnShellProcess,
      fetchHealth: deps.fetchHealth ?? defaultFetchHealth,
      now: deps.now ?? Date.now,
      log: deps.log ?? createLogger(),
    };
  }

  get state(): InstanceState {
    return this.#state;
  }

  /** 当前 agy-shell 句柄（测试与 RSS 采样消费）；未运行或已停止为 undefined。 */
  get shell(): ShellProcess | undefined {
    return this.#shell;
  }

  /** 本次 start() 完成时刻（毫秒 epoch）；未启动过为 undefined。reaper 空闲锚点回退用。 */
  get startedAt(): number | undefined {
    return this.#startedAtMs;
  }

  health(): InstanceHealth {
    const pid = this.#shell?.pid;
    return {
      identityId: this.identityId,
      state: this.#state,
      activeRounds: this.#activeRounds,
      lastActivityAt: this.#lastHealth?.last_activity_at ?? null,
      ...(pid !== undefined ? { pid } : {}),
    };
  }

  /**
   * 拉起 agy-shell 并等待就绪；成功后 state=ready。重复调用返回同一在途 Promise；
   * 非 starting 态调用抛 IllegalTransitionError（重启路径必须先 unhealthy→starting）。
   */
  start(): Promise<void> {
    if (this.#startPromise !== undefined) return this.#startPromise;
    if (this.#state !== 'starting') {
      return Promise.reject(new Error(`start() 需要实例处于 starting 态（当前 ${this.#state}）`));
    }
    const run = this.#runStart();
    this.#startPromise = run.finally(() => {
      this.#startPromise = undefined;
    });
    return this.#startPromise;
  }

  async #runStart(): Promise<void> {
    const log = this.#deps.log;

    // verify 来源守卫（ledger 绑定事项 1）：receiptPath / expectedSha256 至少其一，
    // 两者都没配 → 启动失败（fail closed），转 unhealthy 并计 config_missing。
    if (this.#config.receiptPath === undefined && this.#config.expectedSha256 === undefined) {
      metrics.counter('jupiter_agy_process_start_failures_total', { reason: 'config_missing' });
      log.error('agy_instance_start_config_invalid', { identity_id: this.identityId });
      this.#setState('unhealthy');
      throw new StartConfigError();
    }

    try {
      const dir = allocateIdentityDir(this.#config.identityRoot, this.identityId);
      // 就绪文件每次拉起唯一（防读到上一轮陈旧 {pid,port}），放临时目录不污染身份目录。
      const readyFile = path.join(os.tmpdir(), `agy-shell-ready-${this.identityId}-${randomUUID()}.json`);
      // 生产 env 组装：先过 sanitizeShellEnv（剔 AGY_STATE_DIR，防绕过身份目录隔离），
      // 再注入 seat-agent→agy-shell 环境契约键。
      const env = sanitizeShellEnv({
        ...process.env,
        AGY_SHELL_IDENTITY_ID: this.identityId,
        AGY_SHELL_IDENTITY_ROOT: dir.root,
        AGY_SHELL_READY_FILE: readyFile,
        AGY_BIN: this.#config.agyBin,
      });
      const shell = await this.#deps.spawnShell({
        entryPath: this.#config.agyShellEntryPath,
        env,
        readyTimeoutMs: this.#config.readyTimeoutMs,
        verify: {
          mode: 'required',
          binaryPath: this.#config.agyBin,
          ...(this.#config.receiptPath !== undefined ? { receiptPath: this.#config.receiptPath } : {}),
          ...(this.#config.expectedSha256 !== undefined ? { expectedSha256: this.#config.expectedSha256 } : {}),
        },
      });
      // 竞态复查（修复轮 1 Important）：spawnShell 等待期间 stop() 可能已把实例推到
      // stopped（starting→stopped 合法边）——此时若照常赋值 #shell 并 setState('ready')，
      // stopped→ready 非法转换抛错、catch 二次抛错掩盖原因，子进程成活泄漏且无人监听
      // 退出、无 kill 调度。处理：不赋值、不转态，立即回收刚拉起的子进程后正常返回
      //（start() 的调用方从 podHealth 观测到 stopped 即可）。
      if (this.#state === 'stopped' || this.#state === 'draining') {
        log.warn('agy_instance_start_raced_stop', { identity_id: this.identityId, pid: shell.pid, state: this.#state });
        await shell.kill();
        fs.unlink(readyFile, () => {});
        return;
      }

      this.#shell = shell;
      this.#lastHealth = undefined;
      this.#setState('ready');
      this.#startedAtMs = this.#deps.now();
      log.info('agy_instance_started', { identity_id: this.identityId, pid: shell.pid, port: shell.port });

      // 就绪文件使命完成，尽力清理（失败不影响运行）。
      fs.unlink(readyFile, () => {});

      // 退出监听：仅当句柄仍是当前 shell（重启换代/计划内停止后忽略旧事件）。
      void shell.waitExit().then((info) => {
        if (this.#shell !== shell) return;
        this.onProcessExit(info);
      });
    } catch (err) {
      // spawn 阶段失败（ShaMismatchError / 就绪超时 / 提前退出等）：转 unhealthy。
      // sha_mismatch 计数已由 shell-process 写入 start_failures_total，这里不重复计。
      log.error('agy_instance_start_failed', {
        identity_id: this.identityId,
        reason: err instanceof Error ? err.message : String(err),
      });
      // 竞态守卫（修复轮 1 Important）：spawn 等待期间 stop() 已到（stopped/draining）时，
      // stopped→unhealthy 非法转换会抛 IllegalTransitionError 掩盖原始 spawn 错误——
      // 保持 stopped 不再 setState，直接抛原始错误。
      if (this.#state === 'stopped' || this.#state === 'draining') {
        throw err;
      }
      this.#setState('unhealthy');
      throw err;
    }
  }

  /**
   * 强制停止：转换到 stopped 后杀进程（SIGTERM→宽限→SIGKILL，完成后才 resolve）。
   * busy 态无直停边（必须先 draining，spec 优雅排空），抛 IllegalTransitionError。
   * 幂等：已 stopped 直接返回。
   */
  async stop(): Promise<void> {
    if (this.#state === 'stopped') return;
    if (this.#restartTimer !== undefined) {
      clearTimeout(this.#restartTimer);
      this.#restartTimer = undefined;
    }
    this.#setState('stopped');
    const shell = this.#shell;
    this.#shell = undefined;
    this.#lastHealth = undefined;
    this.#activeRounds = 0;
    if (shell !== undefined) {
      await shell.kill();
    }
    this.#deps.log.info('agy_instance_stopped', { identity_id: this.identityId });
  }

  /** 回合开始计数（Task 10 接线）：ready→busy，busy 继续累加；其他态拒绝。 */
  markBusy(): void {
    const current = this.#state;
    if (current !== 'ready' && current !== 'busy') {
      throw new IllegalTransitionError(current, 'busy');
    }
    this.#activeRounds += 1;
    if (current === 'ready') {
      this.#setState('busy');
    }
  }

  /** 回合结束计数：归零且处于 busy 时回 ready；多余调用是 no-op（不产生负计数）。 */
  markIdle(): void {
    if (this.#activeRounds <= 0) return;
    this.#activeRounds -= 1;
    if (this.#activeRounds === 0 && this.#state === 'busy') {
      this.#setState('ready');
    }
  }

  /**
   * 排空开始推态（Task 11 drain 执行器消费）：busy→draining（spec 优雅排空的唯一入口边）。
   * 仅 busy 有此边：ready 等无在途回合实例不经 draining，由排空完成阶段直接 stop()；
   * 推态后在途回合结算只减计数（markIdle 在 draining 态不回 ready），终态归 stop()。
   */
  markDraining(): void {
    this.#setState('draining');
  }

  /**
   * reaper 专用：把无在途回合的 ready 实例标记为 idle 回收候选（ready→idle）。
   * 非法态调用被状态机拒绝（busy→idle 非法：必须先排空回 ready）。
   */
  markIdleCandidate(): void {
    this.#setState('idle');
  }

  /** 最近一次健康观测时刻（毫秒 epoch，诊断面）；从未观测为 undefined。 */
  get lastHealthPollAt(): number | undefined {
    return this.#lastHealthPollAt;
  }

  /**
   * 缓存最近一次健康观测（#18，harden-agy-runtime 2.2；reaper tick 消费）。
   * health===null（轮询失败）保持旧缓存不翻转（spec「不凭猜测翻转状态」——子进程
   * 无响应可能是瞬时抖动，不能据此宣布熔断）；否则按 ok 缓存，失败体带 degraded_reason。
   */
  recordHealthObservation(health: ShellHealth | null): void {
    this.#lastHealthPollAt = Date.now();
    if (health === null) return;
    this.#healthOk = health.ok;
    this.#healthReason = health.ok === false ? (health.degraded_reason ?? 'unknown') : undefined;
  }

  /**
   * 读熔断缓存（#18）：缓存 ok===false 时返回 {reason}，否则（ok 为 true/未知）undefined。
   * podHealth degraded 聚合与 rounds 熔断闸消费；agy-shell breaker 是最终裁决。
   */
  healthDegraded(): { reason: string } | undefined {
    if (this.#healthOk !== false) return undefined;
    return { reason: this.#healthReason ?? 'unknown' };
  }

  /**
   * 进程退出处理（简报接口；通常由 start() 注册的退出监听调用）。
   * 计划内停止（stopped）与已处理的 unhealthy 忽略；其余按意外退出处理：
   * 健康失败计数 +1 → unhealthy → 按配置延迟重启（start() 自身失败不再触发重启）。
   */
  onProcessExit(info: { code: number | null; signal: string | null }): void {
    this.#shell = undefined;
    if (this.#state === 'stopped' || this.#state === 'unhealthy') return;
    metrics.counter('jupiter_agy_health_failures_total', { identity_id: this.identityId });
    this.#deps.log.warn('agy_instance_unexpected_exit', {
      identity_id: this.identityId,
      code: info.code,
      signal: info.signal,
      previous_state: this.#state,
    });
    this.#setState('unhealthy');
    if (this.#config.restartOnCrash) {
      this.#deps.log.info('agy_instance_restart_scheduled', { identity_id: this.identityId, delay_ms: RESTART_DELAY_MS });
      this.#restartTimer = setTimeout(() => {
        this.#restartTimer = undefined;
        if (this.#state !== 'unhealthy') return;
        this.#setState('starting');
        void this.start().catch(() => {});
      }, RESTART_DELAY_MS);
      this.#restartTimer.unref?.();
    }
  }

  /** 拉取并缓存 agy-shell /healthz；无运行中进程或轮询失败返回 null（不更新缓存）。 */
  async pollHealth(): Promise<ShellHealth | null> {
    const shell = this.#shell;
    if (shell === undefined) return null;
    try {
      const health = await this.#deps.fetchHealth(shell.port);
      this.#lastHealth = health;
      return health;
    } catch {
      return null;
    }
  }

  /** RSS 字节采样：ps -o rss= -p <pid>（KB）×1024，macOS/Linux 通用；不可采样返回 null。 */
  async sampleRssBytes(): Promise<number | null> {
    const pid = this.#shell?.pid;
    if (pid === undefined) return null;
    try {
      const { stdout } = await execFileAsync('ps', ['-o', 'rss=', '-p', String(pid)], { timeout: 2_000 });
      const kb = Number.parseInt(stdout.trim(), 10);
      if (!Number.isFinite(kb) || kb <= 0) return null;
      return kb * 1024;
    } catch {
      return null;
    }
  }

  /** 状态推进唯一入口：经 instance-state.transition 校验，非法即抛。 */
  #setState(to: InstanceState): void {
    this.#state = transition(this.#state, to);
  }
}

/**
 * 实例注册表（简报接口）：get/list/remove/podHealth。podHealth 口径：
 * healthy = ready|busy|idle 计数（活且可服务的三态）；unhealthy = 处于 unhealthy 的
 * identityId 列表（spec「不把该身份继续标为可派单」的聚合面）；states = 七态零填充计数；
 * degraded = 上游熔断缓存命中的存活实例列表（#18 追加字段，healthy/unhealthy/states
 * 口径不变——degraded 是健康子视图，不是生命周期状态，design D1）。
 */
export interface PodHealth {
  healthy: number;
  unhealthy: string[];
  states: Record<InstanceState, number>;
  degraded: Array<{ identityId: string; reason: string }>;
}

export class InstanceRegistry {
  #instances = new Map<string, InstanceLike>();

  constructor(initial?: readonly InstanceLike[]) {
    for (const inst of initial ?? []) {
      this.add(inst);
    }
  }

  add(inst: InstanceLike): void {
    if (this.#instances.has(inst.identityId)) {
      throw new Error(`身份实例已注册：${inst.identityId}`);
    }
    this.#instances.set(inst.identityId, inst);
  }

  get(identityId: string): InstanceLike | undefined {
    return this.#instances.get(identityId);
  }

  /**
   * 注销实例（#26 停止注销，design D2）：stop 成功（state==='stopped'）后释放名额，
   * 同 identityId 可重新 start。不存在为 no-op；非 stopped 实例不允许移除
   * （注销只跟随停止成功，防误删存活实例的名额）。
   */
  remove(identityId: string): void {
    const inst = this.#instances.get(identityId);
    if (inst === undefined) return;
    if (inst.state !== 'stopped') {
      throw new Error(`仅允许移除 stopped 实例：${identityId}`);
    }
    this.#instances.delete(identityId);
  }

  list(): InstanceLike[] {
    return [...this.#instances.values()];
  }

  podHealth(): PodHealth {
    const states: Record<InstanceState, number> = {
      starting: 0,
      ready: 0,
      busy: 0,
      idle: 0,
      unhealthy: 0,
      draining: 0,
      stopped: 0,
    };
    const unhealthy: string[] = [];
    const degraded: Array<{ identityId: string; reason: string }> = [];
    let healthy = 0;
    for (const inst of this.#instances.values()) {
      states[inst.state] += 1;
      if (inst.state === 'ready' || inst.state === 'busy' || inst.state === 'idle') {
        healthy += 1;
      } else if (inst.state === 'unhealthy') {
        unhealthy.push(inst.identityId);
      }
      // degraded 聚合（#18）：存活实例的熔断缓存命中（ok===false）即收集；unhealthy
      // 进程已死不在此列（已由 unhealthy 列表表达），stopped 是终态且已随注销移除。
      const hit = inst.healthDegraded?.();
      if (isAliveLocalState(inst.state) && hit !== undefined) {
        degraded.push({ identityId: inst.identityId, reason: hit.reason });
      }
    }
    return { healthy, unhealthy, states, degraded };
  }
}
