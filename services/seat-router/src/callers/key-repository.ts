import { type QueryRunner } from '../db/client.js';

export type ApiKeyStatus = 'active' | 'revoked';

/** api_keys 表的完整读取形态。明文密钥与哈希计算不在此处（生成属于密钥管理流程）。 */
export interface ApiKeyRecord {
  keyId: string;
  callerId: string;
  keyPrefix: string;
  keyHash: string;
  status: ApiKeyStatus;
  expiresAt: Date | null;
  lastUsedAt: Date | null;
  createdAt: Date;
  revokedAt: Date | null;
}

export interface ApiKeyCreateInput {
  /** 可省略：省略时由数据库 gen_random_uuid() 生成。 */
  keyId?: string;
  callerId: string;
  /** 页面展示用的短前缀（如 sk-seat-<前6位>），不含可恢复完整密钥的信息。 */
  keyPrefix: string;
  /** SHA-256 十六进制哈希（64 字符），数据库唯一。 */
  keyHash: string;
  expiresAt?: Date | null;
}

const KEY_COLUMNS =
  'key_id, caller_id, key_prefix, key_hash, status, expires_at, last_used_at, created_at, revoked_at';

interface ApiKeyRow {
  key_id: string;
  caller_id: string;
  key_prefix: string;
  key_hash: string;
  status: string;
  expires_at: Date | null;
  last_used_at: Date | null;
  created_at: Date;
  revoked_at: Date | null;
}

/** status 取值由表上的 CHECK 约束保证，读取时收窄即可。 */
function toKey(row: ApiKeyRow): ApiKeyRecord {
  return {
    keyId: row.key_id,
    callerId: row.caller_id,
    keyPrefix: row.key_prefix,
    keyHash: row.key_hash,
    status: row.status as ApiKeyStatus,
    expiresAt: row.expires_at,
    lastUsedAt: row.last_used_at,
    createdAt: row.created_at,
    revokedAt: row.revoked_at,
  };
}

/** api_keys 的数据访问。所有 SQL 参数化，表名依赖连接池固定在 seat_control 的 search_path。 */
export class ApiKeyRepository {
  constructor(private readonly pool: QueryRunner) {}

  async findByHash(keyHash: string): Promise<ApiKeyRecord | null> {
    const result = await this.pool.query<ApiKeyRow>(`SELECT ${KEY_COLUMNS} FROM api_keys WHERE key_hash = $1`, [
      keyHash,
    ]);
    const row = result.rows[0];
    return row ? toKey(row) : null;
  }

  async create(input: ApiKeyCreateInput): Promise<ApiKeyRecord> {
    // 列清单按需生成（key_id 省略时走 gen_random_uuid() 默认值），列名是固定字面量，值全部参数化。
    const columns = ['caller_id', 'key_prefix', 'key_hash', 'expires_at'];
    const values: unknown[] = [input.callerId, input.keyPrefix, input.keyHash, input.expiresAt ?? null];
    if (input.keyId !== undefined) {
      columns.unshift('key_id');
      values.unshift(input.keyId);
    }
    const placeholders = columns.map((_, index) => `$${index + 1}`).join(', ');
    const result = await this.pool.query<ApiKeyRow>(
      `INSERT INTO api_keys (${columns.join(', ')}) VALUES (${placeholders}) RETURNING ${KEY_COLUMNS}`,
      values
    );
    const row = result.rows[0];
    if (!row) throw new Error('api_keys insert returned no row');
    return toKey(row);
  }

  async listByCaller(callerId: string): Promise<ApiKeyRecord[]> {
    const result = await this.pool.query<ApiKeyRow>(
      `SELECT ${KEY_COLUMNS} FROM api_keys WHERE caller_id = $1 ORDER BY created_at DESC, key_id`,
      [callerId]
    );
    return result.rows.map(toKey);
  }

  /**
   * 吊销 key。限定 caller_id 防止跨接入方操作；只迁移 active → revoked，
   * 因此重复吊销或吊销不存在的 key 返回 null，revoked_at 保留首次吊销时间。
   */
  async revoke(keyId: string, callerId: string): Promise<ApiKeyRecord | null> {
    const result = await this.pool.query<ApiKeyRow>(
      `UPDATE api_keys SET status = 'revoked', revoked_at = now()
       WHERE key_id = $1 AND caller_id = $2 AND status = 'active'
       RETURNING ${KEY_COLUMNS}`,
      [keyId, callerId]
    );
    const row = result.rows[0];
    return row ? toKey(row) : null;
  }

  /**
   * 更新最近使用时间，按 key 每分钟最多一次（design.md §2），
   * 避免每个请求都写 PostgreSQL。传入 now 使节流窗口可测试。
   * 距上次更新不足 1 分钟、或 key 不存在时返回 null（不更新）。
   */
  async touchLastUsed(keyId: string, now: Date): Promise<ApiKeyRecord | null> {
    const result = await this.pool.query<ApiKeyRow>(
      `UPDATE api_keys SET last_used_at = $2
       WHERE key_id = $1 AND (last_used_at IS NULL OR last_used_at < $2::timestamptz - interval '1 minute')
       RETURNING ${KEY_COLUMNS}`,
      [keyId, now]
    );
    const row = result.rows[0];
    return row ? toKey(row) : null;
  }
}
