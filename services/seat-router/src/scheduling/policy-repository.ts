import { type QueryRunner } from '../db/client.js';

/** scheduling_policy 表的完整读取形态（字段名 camelCase 化）。 */
export interface SchedulingPolicyRecord {
  policyData: Record<string, unknown>;
  version: number;
  updatedBy: string;
  updatedAt: Date;
}

interface PolicyRow {
  policy_data: Record<string, unknown>;
  version: number;
  updated_by: string;
  updated_at: Date;
}

/** 库列名（snake_case）→ 读取形态（camelCase），结构校验归应用层 zod，这里只做映射。 */
function toPolicy(row: PolicyRow): SchedulingPolicyRecord {
  return {
    policyData: row.policy_data,
    version: row.version,
    updatedBy: row.updated_by,
    updatedAt: row.updated_at,
  };
}

/**
 * scheduling_policy（单行全局调度策略，policy_key 固定 'global'）的数据访问。
 * put 用单条 INSERT ... ON CONFLICT 原子 upsert：首次插入走库层 version 默认值 1，
 * 冲突时由数据库在原行上自增 version，不做应用层读-改-写，无并发丢失更新窗口。
 * 不提供 delete：全局策略行始终存在（put 过之后），回退语义归应用层。
 */
export class PolicyRepository {
  constructor(private readonly runner: QueryRunner) {}

  /** 读取 global 策略；从未写入过（表为空）时返回 null。 */
  async get(): Promise<SchedulingPolicyRecord | null> {
    const result = await this.runner.query<PolicyRow>(
      `SELECT policy_data, version, updated_by, updated_at
       FROM scheduling_policy
       WHERE policy_key = 'global'`
    );
    const row = result.rows[0];
    return row ? toPolicy(row) : null;
  }

  /** 原子 upsert global 策略行：首次 put version=1（库层默认），此后每次写入自增 1。 */
  async put(
    policyData: Record<string, unknown>,
    updatedBy: string
  ): Promise<SchedulingPolicyRecord> {
    const result = await this.runner.query<PolicyRow>(
      `INSERT INTO scheduling_policy (policy_key, policy_data, updated_by)
       VALUES ($1, $2, $3)
       ON CONFLICT (policy_key)
       DO UPDATE SET policy_data = $2,
                     version = scheduling_policy.version + 1,
                     updated_by = $3,
                     updated_at = now()
       RETURNING policy_data, version, updated_by, updated_at`,
      ['global', policyData, updatedBy]
    );
    const row = result.rows[0];
    if (!row) throw new Error('scheduling_policy upsert returned no row');
    return toPolicy(row);
  }
}
