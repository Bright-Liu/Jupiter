/**
 * seat-agent 配置面（tasks.md 3.3，ledger 绑定事项 1）：环境变量 → SeatAgentConfig。
 *
 * verify 来源（AGY_AGENT_RECEIPT_PATH / AGY_AGENT_EXPECTED_SHA256）在本层不做
 * 「至少其一」校验——守卫放在 IdentityInstance.start()（fail closed 到 unhealthy 并
 * 计数），单测覆盖「两者都没配 → 启动失败」；配置层放行是为了保留纯观测/排空场景
 * 的服务可启动性。
 *
 * 命名约定：AGENT_* 为 seat-agent 自身面（监听/认证/回收），AGY_AGENT_* 为传给
 * agy 发布物与 agy-shell 的启动参数面。
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** 配置非法（缺必需项、数值非法、格式不符）。message 只含键名与原因，不含值。 */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

/** seat-agent 配置。字段含义与缺省值见 loadConfig 各键注释。 */
export interface SeatAgentConfig {
  /** 身份目录根（AGENT_IDENTITY_ROOT）：每个身份在其下派生 <id>/{gemini,app-data}。必需。 */
  identityRoot: string;
  /** agy 发布物路径（AGY_AGENT_AGY_BIN），spawn 前按收据/期望摘要校验。缺省 'agy'（走 PATH）。 */
  agyBin: string;
  /**
   * agy-shell 入口（AGY_AGENT_SHELL_ENTRY，services/agy-shell/dist/main.js）。
   * 缺省按本模块位置解析同仓兄弟服务（services/seat-agent 与 services/agy-shell 同层部署）。
   */
  agyShellEntryPath: string;
  /** agy 发布物安装收据（AGY_AGENT_RECEIPT_PATH）。与 expectedSha256 至少配其一才能启动身份。 */
  receiptPath?: string;
  /** agy 发布物期望 SHA-256（AGY_AGENT_EXPECTED_SHA256，64 位十六进制）。与收据至少配其一。 */
  expectedSha256?: string;
  /** 进程异常退出后是否重新拉起（AGENT_RESTART_ON_CRASH，'1'/'true'）。缺省 false。 */
  restartOnCrash: boolean;
  /** agy-shell 就绪等待上限（AGENT_READY_TIMEOUT_MS）。缺省 20000。 */
  readyTimeoutMs: number;
  /** 服务间认证令牌（AGENT_SERVICE_TOKEN）。未配置时监听强制 127.0.0.1。 */
  serviceToken?: string;
  /** 监听地址（AGENT_LISTEN_HOST）。仅 serviceToken 已配置时允许非回环。缺省 127.0.0.1。 */
  listenHost: string;
  /** 管理接口监听端口（AGENT_PORT）。缺省 8790。 */
  port: number;
  /** 空闲回收阈值（AGENT_IDLE_TIMEOUT_MS）。缺省 900000（15 分钟，design D5 取下限）。 */
  idleTimeoutMs: number;
  /** reaper 巡检间隔（AGENT_REAP_INTERVAL_MS）。缺省 60000。 */
  reapIntervalMs: number;
}

const HEX_SHA256 = /^[0-9a-fA-F]{64}$/;

function optionalString(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const raw = env[key]?.trim();
  return raw !== undefined && raw !== '' ? raw : undefined;
}

function numberField(env: NodeJS.ProcessEnv, key: string, fallback: number, test: (n: number) => boolean, fact: string): number {
  const raw = optionalString(env, key);
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || !test(n)) {
    throw new ConfigError(`配置 ${key} 非法：${fact}`);
  }
  return n;
}

/** agy-shell 入口缺省解析：本模块位于 services/seat-agent/dist(config 编译产物同层)，兄弟目录即 services/agy-shell/dist/main.js。 */
function defaultShellEntry(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, '../../agy-shell/dist/main.js');
}

/**
 * 解析配置。env 缺省传 process.env（测试注入构造环境）。
 * AGENT_IDENTITY_ROOT 必需：身份目录位置决定凭据与会话状态落盘位置，不设隐式缺省。
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): SeatAgentConfig {
  const identityRoot = optionalString(env, 'AGENT_IDENTITY_ROOT');
  if (identityRoot === undefined) {
    throw new ConfigError('缺少必需配置：AGENT_IDENTITY_ROOT（身份目录根，不设隐式缺省）');
  }

  const receiptPath = optionalString(env, 'AGY_AGENT_RECEIPT_PATH');
  const expectedSha256 = optionalString(env, 'AGY_AGENT_EXPECTED_SHA256');
  if (expectedSha256 !== undefined && !HEX_SHA256.test(expectedSha256)) {
    throw new ConfigError('配置 AGY_AGENT_EXPECTED_SHA256 非法：需要 64 位十六进制摘要');
  }
  const restartRaw = optionalString(env, 'AGENT_RESTART_ON_CRASH');
  const listenHost = optionalString(env, 'AGENT_LISTEN_HOST') ?? '127.0.0.1';

  return {
    identityRoot,
    agyBin: optionalString(env, 'AGY_AGENT_AGY_BIN') ?? 'agy',
    agyShellEntryPath: optionalString(env, 'AGY_AGENT_SHELL_ENTRY') ?? defaultShellEntry(),
    ...(receiptPath !== undefined ? { receiptPath } : {}),
    ...(expectedSha256 !== undefined ? { expectedSha256 } : {}),
    restartOnCrash: restartRaw === '1' || restartRaw === 'true',
    readyTimeoutMs: numberField(env, 'AGENT_READY_TIMEOUT_MS', 20_000, (n) => n > 0, '必须大于 0'),
    ...(optionalString(env, 'AGENT_SERVICE_TOKEN') !== undefined ? { serviceToken: optionalString(env, 'AGENT_SERVICE_TOKEN') } : {}),
    listenHost,
    port: numberField(env, 'AGENT_PORT', 8790, (n) => Number.isInteger(n) && n >= 0 && n <= 65535, '必须是 0-65535 的整数'),
    idleTimeoutMs: numberField(env, 'AGENT_IDLE_TIMEOUT_MS', 900_000, (n) => n > 0, '必须大于 0'),
    reapIntervalMs: numberField(env, 'AGENT_REAP_INTERVAL_MS', 60_000, (n) => n > 0, '必须大于 0'),
  };
}
