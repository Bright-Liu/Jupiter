import { type QueryRunner } from '../db/client.js';

/** pool_identities.channel 的取值集合，由库层 CHECK 约束保证，读取时收窄即可。 */
export type IdentityChannel = 'channel1' | 'channel2';

/** pool_identities 表的完整读取形态（字段名 camelCase 化）。 */
export interface PoolIdentityRecord {
  identityId: string;
  channel: IdentityChannel;
  projectRef: string;
  credentialRef: string;
  allowedModels: string[];
  maxConcurrency: number;
  enabled: boolean;
  tosFrozen: boolean;
  cooldownUntil: Date | null;
  quotaExhausted: boolean;
  notes: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface PoolIdentityCreateInput {
  identityId: string;
  channel: IdentityChannel;
  projectRef: string;
  credentialRef: string;
  allowedModels: string[];
  maxConcurrency: number;
  enabled?: boolean;
  tosFrozen?: boolean;
  cooldownUntil?: Date | null;
  quotaExhausted?: boolean;
  notes?: string;
}

/**
 * update 允许修改的字段；identity_id 与 channel 不可改，物理删除不存在
 * （design.md：身份下线走 enabled=false，与 callers 一期只停用同口径）。
 */
export interface PoolIdentityPatch {
  projectRef?: string;
  credentialRef?: string;
  allowedModels?: string[];
  maxConcurrency?: number;
  enabled?: boolean;
  tosFrozen?: boolean;
  cooldownUntil?: Date | null;
  quotaExhausted?: boolean;
  notes?: string;
}

/** update 白名单：camelCase patch 字段 → 数据库列名。SQL 的 SET 段只从这里生成。 */
const IDENTITY_PATCH_COLUMNS = {
  projectRef: 'project_ref',
  credentialRef: 'credential_ref',
  allowedModels: 'allowed_models',
  maxConcurrency: 'max_concurrency',
  enabled: 'enabled',
  tosFrozen: 'tos_frozen',
  cooldownUntil: 'cooldown_until',
  quotaExhausted: 'quota_exhausted',
  notes: 'notes',
} as const;

/**
 * 校验 update patch 并产出 (列名, 参数值) 列表。
 * 非白名单字段（含自有 __proto__ 等键）与空 patch 都抛错；列名全部来自固定映射，
 * 值交给 $n 参数占位，绝不拼接进 SQL 文本。
 */
function identityPatchAssignments(patch: PoolIdentityPatch): Array<readonly [column: string, value: unknown]> {
  const assignments: Array<readonly [column: string, value: unknown]> = [];
  for (const [key, value] of Object.entries(patch)) {
    // 必须用自有属性判断：普通索引访问会让 '__proto__' 命中 Object.prototype 上的访问器，
    // 把原型链上的键误判成白名单字段。
    if (!Object.hasOwn(IDENTITY_PATCH_COLUMNS, key)) {
      throw new Error(`identity update rejected: field '${key}' is not whitelisted`);
    }
    const column: string = IDENTITY_PATCH_COLUMNS[key as keyof typeof IDENTITY_PATCH_COLUMNS];
    assignments.push([column, value] as const);
  }
  if (assignments.length === 0) {
    throw new Error('identity update rejected: patch must contain at least one whitelisted field');
  }
  return assignments;
}

const IDENTITY_COLUMNS =
  'identity_id, channel, project_ref, credential_ref, allowed_models, max_concurrency, enabled, tos_frozen, cooldown_until, quota_exhausted, notes, created_at, updated_at';

interface IdentityRow {
  identity_id: string;
  channel: string;
  project_ref: string;
  credential_ref: string;
  allowed_models: string[];
  max_concurrency: number;
  enabled: boolean;
  tos_frozen: boolean;
  cooldown_until: Date | null;
  quota_exhausted: boolean;
  notes: string | null;
  created_at: Date;
  updated_at: Date;
}

/** channel 取值由表上的 CHECK 约束保证，读取时收窄即可。 */
function toIdentity(row: IdentityRow): PoolIdentityRecord {
  return {
    identityId: row.identity_id,
    channel: row.channel as IdentityChannel,
    projectRef: row.project_ref,
    credentialRef: row.credential_ref,
    allowedModels: row.allowed_models,
    maxConcurrency: row.max_concurrency,
    enabled: row.enabled,
    tosFrozen: row.tos_frozen,
    cooldownUntil: row.cooldown_until,
    quotaExhausted: row.quota_exhausted,
    notes: row.notes,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * pool_identities 的数据访问。所有 SQL 参数化，表名依赖连接池固定在 seat_control 的 search_path。
 * 不提供 delete：身份下线走 enabled=false（一期只停用，与 callers 同口径）。
 */
export class IdentityRepository {
  constructor(private readonly runner: QueryRunner) {}

  async create(input: PoolIdentityCreateInput): Promise<PoolIdentityRecord> {
    const result = await this.runner.query<IdentityRow>(
      `INSERT INTO pool_identities
         (identity_id, channel, project_ref, credential_ref, allowed_models, max_concurrency,
          enabled, tos_frozen, cooldown_until, quota_exhausted, notes)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       RETURNING ${IDENTITY_COLUMNS}`,
      [
        input.identityId,
        input.channel,
        input.projectRef,
        input.credentialRef,
        input.allowedModels,
        input.maxConcurrency,
        input.enabled ?? true,
        input.tosFrozen ?? false,
        input.cooldownUntil ?? null,
        input.quotaExhausted ?? false,
        input.notes ?? null,
      ]
    );
    const row = result.rows[0];
    if (!row) throw new Error('pool_identities insert returned no row');
    return toIdentity(row);
  }

  async findById(identityId: string): Promise<PoolIdentityRecord | null> {
    const result = await this.runner.query<IdentityRow>(
      `SELECT ${IDENTITY_COLUMNS} FROM pool_identities WHERE identity_id = $1`,
      [identityId]
    );
    const row = result.rows[0];
    return row ? toIdentity(row) : null;
  }

  async list(): Promise<PoolIdentityRecord[]> {
    const result = await this.runner.query<IdentityRow>(
      `SELECT ${IDENTITY_COLUMNS} FROM pool_identities ORDER BY identity_id`
    );
    return result.rows.map(toIdentity);
  }

  async update(identityId: string, patch: PoolIdentityPatch): Promise<PoolIdentityRecord | null> {
    const assignments = identityPatchAssignments(patch);
    const setClause = assignments.map(([column], index) => `${column} = $${index + 1}`).join(', ');
    const values = [...assignments.map(([, value]) => value), identityId];
    const result = await this.runner.query<IdentityRow>(
      `UPDATE pool_identities SET ${setClause}, updated_at = now()
       WHERE identity_id = $${assignments.length + 1}
       RETURNING ${IDENTITY_COLUMNS}`,
      values
    );
    const row = result.rows[0];
    return row ? toIdentity(row) : null;
  }
}
