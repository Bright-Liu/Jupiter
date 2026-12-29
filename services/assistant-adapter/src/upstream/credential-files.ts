/**
 * OAuth 凭据三键文件读取（add-ge-credential-refresh tasks 2.1 / design D1）。
 *
 * 凭据只经挂载 Secret 卷文件进入进程：client_id / client_secret / refresh_token
 * 三个文件，任一缺失或为空即视为「未配置」（返回 null，绝不抛错——吊销 runbook
 * 删除 Secret 后 provider 据此进入 revoked_local）。
 *
 * 短 TTL 内存缓存：Secret 卷由 kubelet 周期同步，fs-watch 语义不稳定（design D1）；
 * TTL 到期后下次读取重读磁盘，让轮换回写与吊销在一个缓存周期内生效。
 * 缓存只存解析后的三键值（与凭据本就驻留进程内存同边界），不落任何持久化。
 */

import { readFile } from 'node:fs/promises';

/** 三键凭据集。值已 trim；不透明于调用方，绝不进日志。 */
export interface CredentialFiles {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
}

export interface CredentialFileStoreDeps {
  /** 环境时钟（epoch ms），测试注入假钟。 */
  now?: () => number;
  /** 文件读取注入缝，测试用内存文件替代磁盘。 */
  readFileImpl?: (path: string, encoding: 'utf8') => Promise<string>;
}

/** 读一个键文件；缺失/不可读/空白值返回 null。 */
async function readKey(
  path: string,
  readFileImpl: (path: string, encoding: 'utf8') => Promise<string>,
): Promise<string | null> {
  try {
    const raw = await readFileImpl(path, 'utf8');
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}

export class CredentialFileStore {
  private readonly dir: string;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly readFileImpl: (path: string, encoding: 'utf8') => Promise<string>;

  private cached: CredentialFiles | null = null;
  private cachedAt = Number.NEGATIVE_INFINITY;

  constructor(dir: string, ttlMs: number, deps: CredentialFileStoreDeps = {}) {
    this.dir = dir;
    this.ttlMs = ttlMs;
    this.now = deps.now ?? Date.now;
    this.readFileImpl = deps.readFileImpl ?? readFile;
  }

  /**
   * 读取三键凭据；任一键缺失/为空返回 null（语义=未配置或已被吊销清空）。
   * TTL 内返回缓存；bypassTtl 跳过缓存强读磁盘（锁等待后重读轮换值用）。
   */
  async read(options: { bypassTtl?: boolean } = {}): Promise<CredentialFiles | null> {
    const fresh = this.now() - this.cachedAt < this.ttlMs;
    if (!options.bypassTtl && fresh && this.cached !== null) {
      return this.cached;
    }
    const loaded = await this.loadFromDisk();
    if (loaded === null) {
      // 未配置/被清空不缓存「负结果」：吊销后 Secret 重建（离职恢复或重新授权）
      // 应在下一个读取立即生效，而不是被负缓存拖住。
      this.cached = null;
      this.cachedAt = Number.NEGATIVE_INFINITY;
      return null;
    }
    this.cached = loaded;
    this.cachedAt = this.now();
    return loaded;
  }

  /** 丢弃缓存，下次 read 强读磁盘。 */
  invalidate(): void {
    this.cached = null;
    this.cachedAt = Number.NEGATIVE_INFINITY;
  }

  private async loadFromDisk(): Promise<CredentialFiles | null> {
    const [clientId, clientSecret, refreshToken] = await Promise.all([
      readKey(`${this.dir}/client_id`, this.readFileImpl),
      readKey(`${this.dir}/client_secret`, this.readFileImpl),
      readKey(`${this.dir}/refresh_token`, this.readFileImpl),
    ]);
    if (clientId === null || clientSecret === null || refreshToken === null) {
      return null;
    }
    return { clientId, clientSecret, refreshToken };
  }
}
