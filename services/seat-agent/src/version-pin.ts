/**
 * 版本固定与 SHA-256 启动校验（tasks.md 3.2 / spec「版本固定与启动校验」）：
 * 安装时对 agy 发布物计算摘要并写收据（writeReceipt），身份启动前校验磁盘上的
 * 发布物摘要与收据/显式期望值一致（verifyAgyBinary），不一致拒绝启动。
 *
 * 跨服务纪律（简报澄清）：agy-shell 的 vendor/binary.ts 有 probeAgyVersion 参考实现，
 * seat-agent 不跨服务 import vendor 源码，只在下方内置精简版 `agy --version` 探测，
 * 并以注释注明来源；授权环境变量剥离清单与 agy-shell STRIPPED_AUTH_ENV_KEYS 同源。
 *
 * 失败语义（reason 枚举与简报逐字一致）：
 * - receipt-mismatch：收据可读但摘要与磁盘文件不符（发布物被篡改/换包）；
 * - expected-mismatch：显式 expectedSha256 与磁盘文件不符；
 * - receipt-unreadable：收据缺失/损坏 JSON/结构不合法（缺合法 sha256 字段）——一律
 *   失败闭合，不因「收据丢了」放行；
 * - 三个 reason 之外的失败（发布物文件本身 IO 错误等）不属于校验结论，直接抛出。
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/** 安装收据：写入时 version 探测失败置 null（简报澄清 2），sha256 恒有值。 */
export interface Receipt {
  version: string | null;
  sha256: string;
  installed_at: string;
}

/** 校验结论；reason 枚举与简报逐字一致，仅在 ok:false 时出现。 */
export interface VerificationResult {
  ok: boolean;
  actualSha256: string;
  expectedSha256?: string;
  version?: string;
  reason?: 'receipt-mismatch' | 'expected-mismatch' | 'receipt-unreadable';
}

/** 摘要校验未通过：spawnShellProcess 校验失败时抛出，Task 9 实例包装层负责转 unhealthy。 */
export class ShaMismatchError extends Error {
  readonly result: VerificationResult;

  constructor(result: VerificationResult) {
    super(`agy 发布物 SHA-256 校验未通过（${result.reason ?? 'unknown'}）`);
    this.name = 'ShaMismatchError';
    this.result = result;
  }
}

/** 流式计算文件 SHA-256（十六进制小写）；文件缺失等 IO 错误向上抛出。 */
function sha256File(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

// 来源：services/agy-shell/src/vendor/binary.ts probeAgyVersion（seat-agent 内置精简版，
// 不跨服务 import vendor 源码）。授权键剥离与 agy-shell STRIPPED_AUTH_ENV_KEYS 同源：
// 探测不携带订阅凭据，防 agy 静默从订阅 OAuth 回落到按量 API key。
const PROBE_STRIPPED_AUTH_ENV_KEYS = ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'AGY_ADC_AUTH', 'DSH_AGY_LOCAL_KEY'] as const;
/** `agy --version` 探测超时（毫秒），与 vendor 参考实现一致取 4000。 */
const PROBE_TIMEOUT_MS = 4_000;

/** 探测发布物版本：取 `--version` 输出首行；失败（不存在/不可执行/超时）返回 undefined。 */
async function probeAgyVersion(binaryPath: string): Promise<string | undefined> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of PROBE_STRIPPED_AUTH_ENV_KEYS) delete env[key];
  try {
    const { stdout, stderr } = await execFileAsync(binaryPath, ['--version'], {
      timeout: PROBE_TIMEOUT_MS,
      env,
    });
    return `${stdout}\n${stderr}`.trim().split(/\r?\n/)[0]?.trim() || undefined;
  } catch {
    return undefined;
  }
}

/**
 * 写安装收据：对发布物算 sha256 并探测版本，JSON 落盘 receiptPath（父目录自动创建）。
 * 探测失败时 version 置 null、sha256 照常写入（简报澄清 2 的取舍：摘要固定不依赖
 * 探测成功，版本字段是诊断信息，探测失败不应阻塞安装收据的落盘）。
 */
export async function writeReceipt(binaryPath: string, receiptPath: string): Promise<Receipt> {
  const sha256 = await sha256File(binaryPath);
  const version = (await probeAgyVersion(binaryPath)) ?? null;
  const receipt: Receipt = { version, sha256, installed_at: new Date().toISOString() };
  fs.mkdirSync(path.dirname(receiptPath), { recursive: true });
  fs.writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');
  return receipt;
}

/** 读收据：缺失/损坏 JSON/缺合法 sha256 字段一律返回 null（失败闭合，不计具体形态）。 */
function readReceipt(receiptPath: string): { version: string | null; sha256: string } | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
    const raw = parsed as Partial<Receipt> | null;
    if (raw === null || typeof raw.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(raw.sha256)) {
      return null;
    }
    return { version: typeof raw.version === 'string' ? raw.version : null, sha256: raw.sha256.toLowerCase() };
  } catch {
    return null;
  }
}

export interface VerifyAgyBinaryOptions {
  /** 要校验的 agy 发布物路径。 */
  binaryPath: string;
  /** 显式期望摘要（十六进制，大小写不敏感）；与 receiptPath 二选一或同给。 */
  expectedSha256?: string;
  /** 安装收据路径；缺失/损坏按 receipt-unreadable 失败闭合。 */
  receiptPath?: string;
}

/**
 * 校验发布物摘要：先收据后显式期望，任一不符即失败（receipt 优先，简报断言清单顺序）。
 *
 * 先比对后执行（修复轮 1 Important 2）：摘要未通过前不执行被拦产物——`--version`
 * 探测只在全部比对通过后进行。因此 ok 结果的 version 是磁盘发布物的自报探测值；
 * 失败结果的 version 只取收据自报值（收据缺失/损坏或收据 version 为 null 时缺省），
 * 绝不执行失败产物来取版本，失败日志也不会出现磁盘自报 version。
 */
export async function verifyAgyBinary(opts: VerifyAgyBinaryOptions): Promise<VerificationResult> {
  const actualSha256 = await sha256File(opts.binaryPath);

  let receipt: { version: string | null; sha256: string } | null = null;
  if (opts.receiptPath !== undefined) {
    receipt = readReceipt(opts.receiptPath);
    if (receipt === null) {
      return failure(opts, actualSha256, null, 'receipt-unreadable');
    }
    if (receipt.sha256 !== actualSha256) {
      return failure(opts, actualSha256, receipt.version, 'receipt-mismatch');
    }
  }
  if (opts.expectedSha256 !== undefined && opts.expectedSha256.toLowerCase() !== actualSha256) {
    return failure(opts, actualSha256, receipt?.version ?? null, 'expected-mismatch');
  }

  // 全部比对通过才执行发布物探测版本（healthy 版本可正常启动的前提已成立）。
  const version = await probeAgyVersion(opts.binaryPath);
  return {
    ok: true,
    actualSha256,
    ...(opts.expectedSha256 !== undefined ? { expectedSha256: opts.expectedSha256 } : {}),
    ...(version !== undefined ? { version } : {}),
  };
}

/** 失败结论组装：version 只收收据自报值（null/缺收据时缺省），不探测磁盘文件。 */
function failure(
  opts: VerifyAgyBinaryOptions,
  actualSha256: string,
  receiptVersion: string | null,
  reason: NonNullable<VerificationResult['reason']>,
): VerificationResult {
  return {
    ok: false,
    actualSha256,
    ...(opts.expectedSha256 !== undefined ? { expectedSha256: opts.expectedSha256 } : {}),
    ...(receiptVersion !== null ? { version: receiptVersion } : {}),
    reason,
  };
}
