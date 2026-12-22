/**
 * agy-shell 子进程拉起（tasks.md 3.1）：spawn `node <entryPath>`，等待就绪握手文件，
 * 暴露 waitExit/kill 给上层状态机（Task 9）。
 *
 * 就绪判定：父进程在 env 注入 AGY_SHELL_READY_FILE 路径，agy-shell 监听完成后把
 * `{pid, port}` 写进该文件（见 agy-shell src/ready-file.ts）；本模块以 25ms 间隔轮询，
 * 超时抛错。轮询前父进程不监听子进程 stdout，不解析日志。
 *
 * 环境契约（seat-agent → agy-shell，docs/internal-api.md 待 Task 10 冻结）：
 * - 调用方注入：AGY_SHELL_IDENTITY_ID、AGY_SHELL_IDENTITY_ROOT、AGY_BIN、
 *   AGY_SHELL_READY_FILE；
 * - 本模块强制注入：AGY_SHELL_PORT=0（内核分配端口，父进程零猜端口）、
 *   AGY_CLI_DISABLE_AUTO_UPDATE=1（子进程运行期禁 CLI 自动更新）。
 *
 * 纪律（简报 Review Focus 第 3 条）：任何失败路径（就绪超时、子进程提前退出、
 * 就绪文件内容不合法）在 throw 前先终止已 spawn 的子进程，防进程泄漏。
 * 终止语义（修复轮 1）：先 SIGTERM，等满宽限期（opts.killGraceMs，缺省 5000）
 * 未退出再升级 SIGKILL，SIGKILL 后确认退出才返回。
 *
 * 版本固定（tasks.md 3.2）：opts.verify 提供时，spawn 前先对 agy 发布物做 SHA-256
 * 收据/期望值校验（src/version-pin.ts）；不 ok 不 spawn，直接 throw ShaMismatchError
 * （实例转 unhealthy 由 Task 9 实例包装层负责），同时累计启动失败计数（本地临时
 * 计数器，指标名 jupiter_agy_process_start_failures_total 待 contracts 注册后迁移）。
 */
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { createLogger } from './logger.js';
import { ShaMismatchError, verifyAgyBinary } from './version-pin.js';

/** 就绪文件内容契约。 */
export interface ReadyPayload {
  pid: number;
  port: number;
}

/** 一个已就绪的 agy-shell 子进程句柄。 */
export interface ShellProcess {
  /** 就绪文件里的 shell 进程 pid（即本 spawn 的子进程）。 */
  pid: number;
  /** shell 实际监听端口（AGY_SHELL_PORT=0 内核分配）。 */
  port: number;
  child: ChildProcess;
  /** 进程退出结果；已退出时立即返回既有结果。 */
  waitExit(): Promise<{ code: number | null; signal: string | null }>;
  /** 先 SIGTERM，宽限期后升级 SIGKILL，进程真正退出后才 resolve。 */
  kill(): Promise<void>;
}

/**
 * spawn 前的发布物摘要校验配置（修复轮 1 Important 1：由可选改必填，防漏接线——
 * 漏接即类型错误）。required 是生产形态：必须按 verifyAgyBinary 的入参契约提供
 * binaryPath，并以 expectedSha256 / receiptPath 至少其一钉住摘要，不 ok 不 spawn。
 * skip 是显式 opt-out，仅限测试中无发布物可校验的场景（如假入口失败路径测试），
 * 在调用点类型上可见，code review 一眼可查。
 */
export type SpawnVerifyOptions =
  | { mode: 'required'; binaryPath: string; expectedSha256?: string; receiptPath?: string }
  | { mode: 'skip' };

export interface SpawnShellProcessOptions {
  /** agy-shell 可执行入口（services/agy-shell/dist/main.js 绝对路径）。 */
  entryPath: string;
  /**
   * 子进程环境变量；必须含 AGY_SHELL_READY_FILE，其余按环境契约注入。
   * 生产组装必须先过 sanitizeShellEnv：整体透传 seat-agent 自身进程环境会把
   * AGY_STATE_DIR 带进子进程，agy-shell/夹具据此重定向状态目录，静默绕过身份
   * 目录隔离。直传 AGY_STATE_DIR 仅限测试夹具（见 test/process/two-identities.test.ts）。
   */
  env: NodeJS.ProcessEnv;
  /** 就绪等待上限（毫秒），超时抛错并终止子进程。 */
  readyTimeoutMs: number;
  /**
   * 失败路径终止子进程时 SIGTERM 后的宽限期（毫秒），未退出即升级 SIGKILL；
   * 缺省 5000，非法值回落默认。测试可调短以快速验证升级路径。
   */
  killGraceMs?: number;
  /**
   * spawn 前的发布物摘要校验（tasks.md 3.2），必填防漏接线（修复轮 1）。
   * 生产必须传 { mode: 'required', ... }（按 verifyAgyBinary 的入参契约给全摘要来源）；
   * { mode: 'skip' } 仅限测试中无发布物可校验的显式豁免。
   */
  verify: SpawnVerifyOptions;
}

/** 就绪文件轮询间隔（毫秒）。 */
export const READY_POLL_INTERVAL_MS = 25;
/** kill 的 SIGTERM 宽限期（毫秒），超时升级 SIGKILL。 */
const KILL_GRACE_MS = 5_000;
/** 失败路径终止子进程：SIGKILL 发出后确认退出的等待上限（毫秒），超限记 warn 后返回。 */
const SIGKILL_CONFIRM_MS = 2_000;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 进程启动失败临时计数器（本地待注册指标 jupiter_agy_process_start_failures_total，
 * 按 reason 标签分组；与 agy-shell src/metrics.ts 的「待注册指标」注释同口径）。
 * Task 9 建 src/metrics.ts（同 agy-shell 精简模式）时把本计数器迁移过去，
 * 读数口与快照面统一，届时删除本模块级 Map。
 */
const startFailureCounts = new Map<string, number>();

/** 累计一次启动失败。 */
function countStartFailure(reason: string): void {
  startFailureCounts.set(reason, (startFailureCounts.get(reason) ?? 0) + 1);
}

/** 读某 reason 的启动失败计数（测试与 Task 9 迁移前观测用）。 */
export function readStartFailureCount(reason: string): number {
  return startFailureCounts.get(reason) ?? 0;
}

/**
 * 生产 env 组装清洗：剔除 AGY_STATE_DIR，返回副本不改入参。
 * agy-shell 进程与其测试夹具都读该变量决定状态目录，若从 seat-agent 自身进程
 * 环境整体透传，会静默绕过身份目录隔离。Task 9 实例层组装 spawnShellProcess
 * 的 env 时必须先过本函数；直传 AGY_STATE_DIR 仅限测试夹具。
 */
export const SHELL_ENV_FORBIDDEN_KEYS: readonly string[] = ['AGY_STATE_DIR'];

export function sanitizeShellEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const cleaned: NodeJS.ProcessEnv = { ...env };
  for (const key of SHELL_ENV_FORBIDDEN_KEYS) delete cleaned[key];
  return cleaned;
}

function alive(child: ChildProcess): boolean {
  return child.exitCode === null && child.signalCode === null;
}

/** 轮询就绪文件直到可解析出 {pid, port}；超时抛错。 */
async function pollReadyFile(readyFile: string, timeoutMs: number): Promise<ReadyPayload> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(readyFile, 'utf8'));
      const { pid, port } = (parsed ?? {}) as Partial<ReadyPayload>;
      if (typeof pid === 'number' && Number.isInteger(pid) && pid > 0 && typeof port === 'number' && Number.isInteger(port) && port > 0) {
        return { pid, port };
      }
      // 结构不对：可能是半写状态，按未就绪继续等，超时统一报错。
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      // ENOENT：还没写出来；SyntaxError：写到一半。都按未就绪继续等。
      if (code !== 'ENOENT' && !(err instanceof SyntaxError)) throw err;
    }
    if (Date.now() >= deadline) {
      throw new Error(`等待 agy-shell 就绪文件超时（${timeoutMs}ms）：${readyFile}`);
    }
    await delay(READY_POLL_INTERVAL_MS);
  }
}

/**
 * 拉起一个 agy-shell 子进程并等它就绪。
 * 就绪文件路径每次拉起应唯一（建议放本次实例的临时目录），避免读到上一轮的陈旧文件。
 */
export async function spawnShellProcess(opts: SpawnShellProcessOptions): Promise<ShellProcess> {
  const readyFile = opts.env.AGY_SHELL_READY_FILE?.trim();
  if (readyFile === undefined || readyFile === '') {
    throw new Error('spawnShellProcess 需要 opts.env.AGY_SHELL_READY_FILE（就绪握手文件路径）');
  }
  if (!(opts.readyTimeoutMs > 0)) {
    throw new Error('spawnShellProcess 需要 opts.readyTimeoutMs > 0');
  }

  const log = createLogger();

  // 版本固定（tasks.md 3.2）：spawn 前校验发布物摘要（verify 必填，skip 仅测试豁免）。
  // required 模式不 ok 不 spawn——此处尚无子进程，直接 throw，无 terminateChild 需求；
  // unhealthy 转换由 Task 9 包装层负责。失败日志的 version 经修复轮 1 后只可能来自
  // 收据自报值（比对未通过不执行被拦产物，见 version-pin.ts verifyAgyBinary 注释）。
  if (opts.verify.mode === 'required') {
    const verdict = await verifyAgyBinary({
      binaryPath: opts.verify.binaryPath,
      expectedSha256: opts.verify.expectedSha256,
      receiptPath: opts.verify.receiptPath,
    });
    if (!verdict.ok) {
      countStartFailure('sha_mismatch');
      // 日志纪律（spec）：只记版本与摘要不匹配事实（摘要/版本/发布物路径），
      // 不含环境变量等其他环境信息。
      log.error('agy_binary_sha_mismatch', {
        binary: opts.verify.binaryPath,
        reason: verdict.reason,
        actual_sha256: verdict.actualSha256,
        ...(verdict.expectedSha256 !== undefined ? { expected_sha256: verdict.expectedSha256 } : {}),
        ...(verdict.version !== undefined ? { version: verdict.version } : {}),
      });
      throw new ShaMismatchError(verdict);
    }
  }

  // 契约注入：端口交给内核分配；运行期禁 CLI 自动更新。其余键原样透传给调用方控制
  // （生产调用方须先过 sanitizeShellEnv，见 SpawnShellProcessOptions.env 注释）。
  const env: NodeJS.ProcessEnv = {
    ...opts.env,
    AGY_SHELL_PORT: '0',
    AGY_CLI_DISABLE_AUTO_UPDATE: '1',
  };

  // 用 process.execPath 而非 PATH 里的 node：父进程怎么起，子进程就用同一个 node。
  const child = spawn(process.execPath, [opts.entryPath], {
    env,
    stdio: ['ignore', 'inherit', 'inherit'],
  });

  let exitSettled = false;
  let settleExit!: (info: { code: number | null; signal: string | null }) => void;
  const exitPromise = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
    settleExit = resolve;
  });
  child.once('exit', (code, signal) => {
    exitSettled = true;
    settleExit({ code, signal: signal ?? null });
  });
  const spawnError = new Promise<never>((_, reject) => {
    child.once('error', reject);
  });

  /** 失败路径：确保子进程终止。调用方随后自行 throw 原始错误。 */
  // 修复轮 1：等待与宽限对齐——先等满宽限期，没退再升级 SIGKILL，升级后确认退出
  // 才返回。旧实现「宽限 5s 定时器 + 最多等 3s + 返回前 clearTimeout」会让忽略
  // SIGTERM 的子进程在 throw 后带活遗留。
  const graceMs = opts.killGraceMs !== undefined && opts.killGraceMs > 0 ? opts.killGraceMs : KILL_GRACE_MS;
  const terminateChild = async (): Promise<void> => {
    if (!alive(child)) return;
    child.kill('SIGTERM');
    await Promise.race([exitPromise, delay(graceMs)]);
    if (!alive(child)) return;
    child.kill('SIGKILL');
    await Promise.race([exitPromise, delay(SIGKILL_CONFIRM_MS)]);
    if (alive(child)) {
      log.warn('agy_shell_sigkill_unconfirmed', { pid: child.pid ?? null });
    }
  };

  log.info('agy_shell_spawned', { pid: child.pid ?? null, entry: opts.entryPath });

  const earlyExit = exitPromise.then((info) => {
    throw new Error(`agy-shell 在就绪前退出：code=${info.code} signal=${info.signal ?? 'null'}`);
  });

  try {
    const payload = await Promise.race([pollReadyFile(readyFile, opts.readyTimeoutMs), earlyExit, spawnError]);
    log.info('agy_shell_ready', { pid: payload.pid, port: payload.port });
    return {
      pid: payload.pid,
      port: payload.port,
      child,
      waitExit: () => exitPromise,
      kill: async () => {
        if (alive(child)) {
          child.kill('SIGTERM');
          const escalation = setTimeout(() => {
            if (alive(child)) child.kill('SIGKILL');
          }, KILL_GRACE_MS);
          try {
            await exitPromise;
          } finally {
            clearTimeout(escalation);
          }
        } else if (!exitSettled) {
          // 已 kill 过但还没挂：等同一份退出结果。
          await exitPromise;
        }
      },
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log.error('agy_shell_start_failed', { reason: message });
    await terminateChild();
    throw err;
  }
}
