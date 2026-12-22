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
 */
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { createLogger } from './logger.js';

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

export interface SpawnShellProcessOptions {
  /** agy-shell 可执行入口（services/agy-shell/dist/main.js 绝对路径）。 */
  entryPath: string;
  /** 子进程环境变量；必须含 AGY_SHELL_READY_FILE，其余按环境契约注入。 */
  env: NodeJS.ProcessEnv;
  /** 就绪等待上限（毫秒），超时抛错并终止子进程。 */
  readyTimeoutMs: number;
  /**
   * 失败路径终止子进程时 SIGTERM 后的宽限期（毫秒），未退出即升级 SIGKILL；
   * 缺省 5000，非法值回落默认。测试可调短以快速验证升级路径。
   */
  killGraceMs?: number;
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
  // 契约注入：端口交给内核分配；运行期禁 CLI 自动更新。其余键原样透传给调用方控制。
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
