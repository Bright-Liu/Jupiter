import { type Pool } from 'pg';
import { type QueryRunner } from '../db/client.js';

export type CallerStatus = 'enabled' | 'disabled';

/** callers 表的完整读取形态（字段名 camelCase 化）。 */
export interface CallerRecord {
  callerId: string;
  displayName: string;
  owner: string;
  status: CallerStatus;
  rpmLimit: number;
  maxConcurrency: number;
  allowedCidrs: string[];
  /** PAYG 兜底显式授权三字段（add-payg-fallback-guard design.md §4.2），默认 false/[]/null。 */
  fallbackEnabled: boolean;
  allowedFallbackFamilies: string[];
  fallbackPolicyId: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface CallerCreateInput {
  callerId: string;
  displayName: string;
  owner: string;
  status: CallerStatus;
  rpmLimit: number;
  maxConcurrency: number;
  allowedCidrs: string[];
  /** 兜底授权由校验层填默认值（false/[]/null）后传入，仓库层不做语义加工。 */
  fallbackEnabled: boolean;
  allowedFallbackFamilies: string[];
  fallbackPolicyId: string | null;
}

/** update 允许修改的字段；caller_id 不可改，物理删除不存在（design.md：一期只停用）。 */
export interface CallerPatch {
  displayName?: string;
  owner?: string;
  status?: CallerStatus;
  rpmLimit?: number;
  maxConcurrency?: number;
  allowedCidrs?: string[];
  fallbackEnabled?: boolean;
  allowedFallbackFamilies?: string[];
  /** 显式传 null 即清空绑定（SQL NULL），fallbackEnabled=false 时的合法操作。 */
  fallbackPolicyId?: string | null;
}

/** caller_models 的一行授权。 */
export interface CallerModelPattern {
  callerId: string;
  pattern: string;
  createdAt: Date;
}

/** update 白名单：camelCase patch 字段 → 数据库列名。SQL 的 SET 段只从这里生成。 */
const CALLER_PATCH_COLUMNS = {
  displayName: 'display_name',
  owner: 'owner',
  status: 'status',
  rpmLimit: 'rpm_limit',
  maxConcurrency: 'max_concurrency',
  allowedCidrs: 'allowed_cidrs',
  fallbackEnabled: 'fallback_enabled',
  allowedFallbackFamilies: 'allowed_fallback_families',
  fallbackPolicyId: 'fallback_policy_id',
} as const;

export type CallerPatchAssignment = readonly [column: string, value: unknown];

/**
 * 校验 update patch 并产出 (列名, 参数值) 列表。
 * 非白名单字段（含自有 __proto__ 等键）与空 patch 都抛错；列名全部来自固定映射，
 * 值交给 $n 参数占位，绝不拼接进 SQL 文本。
 * 值为 null（如显式清空 fallback_policy_id）时原样入列：Object.entries 保留 null，
 * UPDATE 生成 `fallback_policy_id = $n` 并绑定 SQL NULL，即「显式置空」语义。
 */
export function callerPatchAssignments(patch: CallerPatch): CallerPatchAssignment[] {
  const assignments: CallerPatchAssignment[] = [];
  for (const [key, value] of Object.entries(patch)) {
    // 必须用自有属性判断：普通索引访问会让 '__proto__' 命中 Object.prototype 上的访问器，
    // 把原型链上的键误判成白名单字段。
    if (!Object.hasOwn(CALLER_PATCH_COLUMNS, key)) {
      throw new Error(`caller update rejected: field '${key}' is not whitelisted`);
    }
    const column: string = CALLER_PATCH_COLUMNS[key as keyof typeof CALLER_PATCH_COLUMNS];
    assignments.push([column, value]);
  }
  if (assignments.length === 0) {
    throw new Error('caller update rejected: patch must contain at least one whitelisted field');
  }
  return assignments;
}

const CALLER_COLUMNS =
  'caller_id, display_name, owner, status, rpm_limit, max_concurrency, allowed_cidrs, ' +
  'fallback_enabled, allowed_fallback_families, fallback_policy_id, created_at, updated_at';

interface CallerRow {
  caller_id: string;
  display_name: string;
  owner: string;
  status: string;
  rpm_limit: number;
  max_concurrency: number;
  allowed_cidrs: string[];
  fallback_enabled: boolean;
  allowed_fallback_families: string[];
  fallback_policy_id: string | null;
  created_at: Date;
  updated_at: Date;
}

interface PatternRow {
  caller_id: string;
  pattern: string;
  created_at: Date;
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
    fallbackEnabled: row.fallback_enabled,
    allowedFallbackFamilies: row.allowed_fallback_families,
    fallbackPolicyId: row.fallback_policy_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** callers / caller_models 的数据访问。所有 SQL 参数化，表名依赖连接池固定在 seat_control 的 search_path。 */
export class CallerRepository {
  constructor(private readonly pool: QueryRunner) {}

  async findById(callerId: string): Promise<CallerRecord | null> {
    const result = await this.pool.query<CallerRow>(
      `SELECT ${CALLER_COLUMNS} FROM callers WHERE caller_id = $1`,
      [callerId]
    );
    const row = result.rows[0];
    return row ? toCaller(row) : null;
  }

  async create(input: CallerCreateInput): Promise<CallerRecord> {
    const result = await this.pool.query<CallerRow>(
      `INSERT INTO callers (caller_id, display_name, owner, status, rpm_limit, max_concurrency, allowed_cidrs,
                            fallback_enabled, allowed_fallback_families, fallback_policy_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       RETURNING ${CALLER_COLUMNS}`,
      [
        input.callerId,
        input.displayName,
        input.owner,
        input.status,
        input.rpmLimit,
        input.maxConcurrency,
        input.allowedCidrs,
        input.fallbackEnabled,
        input.allowedFallbackFamilies,
        input.fallbackPolicyId,
      ]
    );
    const row = result.rows[0];
    if (!row) throw new Error('caller insert returned no row');
    return toCaller(row);
  }

  async update(callerId: string, patch: CallerPatch): Promise<CallerRecord | null> {
    const assignments = callerPatchAssignments(patch);
    const setClause = assignments.map(([column], index) => `${column} = $${index + 1}`).join(', ');
    const values = [...assignments.map(([, value]) => value), callerId];
    const result = await this.pool.query<CallerRow>(
      `UPDATE callers SET ${setClause}, updated_at = now()
       WHERE caller_id = $${assignments.length + 1}
       RETURNING ${CALLER_COLUMNS}`,
      values
    );
    const row = result.rows[0];
    return row ? toCaller(row) : null;
  }

  async list(): Promise<CallerRecord[]> {
    const result = await this.pool.query<CallerRow>(
      `SELECT ${CALLER_COLUMNS} FROM callers ORDER BY caller_id`
    );
    return result.rows.map(toCaller);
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

  /**
   * 原子替换某接入方的全部模型授权：先删后插放在同一事务，失败整体回滚。
   * 返回替换后的授权列表（按 pattern 排序）。
   *
   * 传入 tx 时直接在调用方给定的执行器上运行（BEGIN/COMMIT 归调用方的事务管，
   * 服务层用它在同一个事务里编排业务行与审计行）；省略时自开事务，
   * 因此绑定 PoolClient 的仓库实例不能省略 tx。
   */
  async replaceModelPatterns(
    callerId: string,
    patterns: string[],
    tx?: QueryRunner
  ): Promise<CallerModelPattern[]> {
    if (tx) return this.replacePatternsOn(tx, callerId, patterns);
    // 独立调用（直连用法）：构造时传的是连接池，自开事务保证先删后插原子。
    const client = await (this.pool as Pool).connect();
    try {
      const replaced = await this.replacePatternsOn(client, callerId, patterns);
      await client.query('COMMIT');
      return replaced;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  /** 在给定执行器上先删后插；不管理事务边界，由调用方（外层事务或独立路径）负责。 */
  private async replacePatternsOn(
    runner: QueryRunner,
    callerId: string,
    patterns: string[]
  ): Promise<CallerModelPattern[]> {
    await runner.query('DELETE FROM caller_models WHERE caller_id = $1', [callerId]);
    const replaced: CallerModelPattern[] = [];
    for (const pattern of patterns) {
      const result = await runner.query<PatternRow>(
        'INSERT INTO caller_models (caller_id, pattern) VALUES ($1, $2) RETURNING caller_id, pattern, created_at',
        [callerId, pattern]
      );
      const row = result.rows[0];
      if (!row) throw new Error('caller_models insert returned no row');
      replaced.push({ callerId: row.caller_id, pattern: row.pattern, createdAt: row.created_at });
    }
    return replaced.sort((a, b) => (a.pattern < b.pattern ? -1 : a.pattern > b.pattern ? 1 : 0));
  }
}
