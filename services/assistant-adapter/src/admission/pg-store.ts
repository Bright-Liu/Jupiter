import type { Pool } from 'pg';

import type {
  ApiKeyRecord,
  ApiKeyStatus,
  ApiKeyStore,
  CallerModelPattern,
  CallerRecord,
  CallerStatus,
  CallerStore,
} from '@jupiter/admission';

/**
 * 通道一 adapter 的只读准入存储，查 seat-router 管理面同一套表。
 *
 * 实现 @jupiter/admission 的 ApiKeyStore 与 CallerStore 两个结构化接口（import type
 * 从包根导入，R2 纪律），只暴露鉴权链需要的 4 个方法。SQL 与 services/seat-router
 * 的 src/callers/key-repository.ts、caller-repository.ts 逐字一致（同一 control-plane
 * schema，表名依赖连接池固定在 seat_control 的 search_path）：
 * - findByHash / touchLastUsed ← key-repository.ts；
 * - findById / listModelPatterns ← caller-repository.ts。
 *
 * 只读纪律：除 touchLastUsed 外不得有任何写语句。touchLastUsed 不是读，但它是
 * 鉴权链的既有写副作用（last_used_at 每 key 每分钟至多一次节流，design.md §2），
 * 原样保留；建表、迁移、密钥与接入方管理全部留在 seat-router 管理面。
 */

/** api_keys 表的查询列清单（逐字照抄 seat-router key-repository.ts 的 KEY_COLUMNS）。 */
const KEY_COLUMNS =
  'key_id, caller_id, key_prefix, key_hash, status, expires_at, last_used_at, created_at, revoked_at';

/** callers 表的查询列清单（逐字照抄 seat-router caller-repository.ts 的 CALLER_COLUMNS）。 */
const CALLER_COLUMNS =
  'caller_id, display_name, owner, status, rpm_limit, max_concurrency, allowed_cidrs, created_at, updated_at';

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

interface CallerRow {
  caller_id: string;
  display_name: string;
  owner: string;
  status: string;
  rpm_limit: number;
  max_concurrency: number;
  allowed_cidrs: string[];
  created_at: Date;
  updated_at: Date;
}

interface PatternRow {
  caller_id: string;
  pattern: string;
  created_at: Date;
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

/** status 取值由表上的 CHECK 约束保证，读取时收窄即可。 */
function toCaller(row: CallerRow): CallerRecord {
  return {
    callerId: row.caller_id,
    displayName: row.display_name,
    owner: row.owner,
    status: row.status as CallerStatus,
    rpmLimit: row.rpm_limit,
    maxConcurrency: row.max_concurrency,
    allowedCidrs: row.allowed_cidrs,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** api_keys / callers / caller_models 的只读数据访问。所有 SQL 参数化，构造注入 pg 连接池便于测试打桩。 */
export class PgAdmissionStore implements ApiKeyStore, CallerStore {
  constructor(private readonly pool: Pool) {}

  async findByHash(keyHash: string): Promise<ApiKeyRecord | null> {
    const result = await this.pool.query<ApiKeyRow>(`SELECT ${KEY_COLUMNS} FROM api_keys WHERE key_hash = $1`, [
      keyHash,
    ]);
    const row = result.rows[0];
    return row ? toKey(row) : null;
  }

  /**
   * 更新最近使用时间，按 key 每分钟最多一次（design.md §2）。
   * 与 seat-router key-repository.ts 同款写语句（见下方 SQL 逐字同句）：
   * 距上次更新不足 1 分钟、或 key 不存在时返回 null（不更新）。
   * 本类唯一允许的写副作用；注释刻意不写 SQL 关键字，让测试的写语句扫描保持精确。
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

  async findById(callerId: string): Promise<CallerRecord | null> {
    const result = await this.pool.query<CallerRow>(
      `SELECT ${CALLER_COLUMNS} FROM callers WHERE caller_id = $1`,
      [callerId]
    );
    const row = result.rows[0];
    return row ? toCaller(row) : null;
  }

  async listModelPatterns(callerId: string): Promise<CallerModelPattern[]> {
    const result = await this.pool.query<PatternRow>(
      `SELECT caller_id, pattern, created_at FROM caller_models WHERE caller_id = $1 ORDER BY pattern`,
      [callerId]
    );
    return result.rows.map((row) => ({
      callerId: row.caller_id,
      pattern: row.pattern,
      createdAt: row.created_at,
    }));
  }
}
