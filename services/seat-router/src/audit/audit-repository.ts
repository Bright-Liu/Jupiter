import { type QueryRunner } from '../db/client.js';

/** admin_audit 表的读取形态。audit_id 是 bigserial，pg 返回 int8 为字符串。 */
export interface AuditRecord {
  auditId: string;
  actor: string;
  actorRole: string;
  action: string;
  callerId: string | null;
  keyId: string | null;
  correlationId: string | null;
  sourceIp: string | null;
  beforeData: Record<string, unknown> | null;
  afterData: Record<string, unknown> | null;
  createdAt: Date;
}

export interface AuditAppendInput {
  actor: string;
  actorRole: string;
  action: string;
  callerId?: string;
  keyId?: string;
  correlationId?: string;
  sourceIp?: string;
  /** 变更前后的非敏感字段快照。白名单过滤由调用方负责，这里绝不组装密钥、哈希或 Authorization。 */
  beforeData?: Record<string, unknown> | null;
  afterData?: Record<string, unknown> | null;
}

/** 审计查询条件：全部可选，limit 必给（由调用方收敛默认与上限）。 */
export interface AuditQuery {
  callerId?: string;
  action?: string;
  from?: Date;
  to?: Date;
  limit: number;
}

interface AuditRow {
  audit_id: string;
  actor: string;
  actor_role: string;
  action: string;
  caller_id: string | null;
  key_id: string | null;
  correlation_id: string | null;
  source_ip: string | null;
  before_data: Record<string, unknown> | null;
  after_data: Record<string, unknown> | null;
  created_at: Date;
}

/**
 * 管理审计的数据访问，只提供 append：表上有触发器禁止 UPDATE/DELETE，
 * 仓库也不暴露任何改删接口（specs：审计记录一期只追加）。
 */
export class AuditRepository {
  constructor(private readonly pool: QueryRunner) {}

  async append(input: AuditAppendInput): Promise<AuditRecord> {
    const result = await this.pool.query<AuditRow>(
      `INSERT INTO admin_audit
         (actor, actor_role, action, caller_id, key_id, correlation_id, source_ip, before_data, after_data)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING
         audit_id, actor, actor_role, action, caller_id, key_id, correlation_id,
         source_ip, before_data, after_data, created_at`,
      [
        input.actor,
        input.actorRole,
        input.action,
        input.callerId ?? null,
        input.keyId ?? null,
        input.correlationId ?? null,
        input.sourceIp ?? null,
        input.beforeData ?? null,
        input.afterData ?? null,
      ]
    );
    const row = result.rows[0];
    if (!row) throw new Error('admin_audit insert returned no row');
    return rowToRecord(row);
  }

  /** 只读查询：按 caller、动作与时间窗过滤，audit_id 倒序。表只追加，这里也不提供任何改删能力。 */
  async list(query: AuditQuery): Promise<AuditRecord[]> {
    const conditions: string[] = [];
    const values: unknown[] = [];
    if (query.callerId !== undefined) {
      values.push(query.callerId);
      conditions.push(`caller_id = $${values.length}`);
    }
    if (query.action !== undefined) {
      values.push(query.action);
      conditions.push(`action = $${values.length}`);
    }
    if (query.from !== undefined) {
      values.push(query.from);
      conditions.push(`created_at >= $${values.length}`);
    }
    if (query.to !== undefined) {
      values.push(query.to);
      conditions.push(`created_at < $${values.length}`);
    }
    values.push(query.limit);
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const result = await this.pool.query<AuditRow>(
      `SELECT audit_id, actor, actor_role, action, caller_id, key_id, correlation_id,
              source_ip, before_data, after_data, created_at
       FROM admin_audit ${where}
       ORDER BY audit_id DESC
       LIMIT $${values.length}`,
      values
    );
    return result.rows.map(rowToRecord);
  }
}

/** 行 → 领域记录的统一映射；before/after 是写入时已白名单过滤的非敏感快照。 */
function rowToRecord(row: AuditRow): AuditRecord {
  return {
    auditId: row.audit_id,
    actor: row.actor,
    actorRole: row.actor_role,
    action: row.action,
    callerId: row.caller_id,
    keyId: row.key_id,
    correlationId: row.correlation_id,
    sourceIp: row.source_ip,
    beforeData: row.before_data,
    afterData: row.after_data,
    createdAt: row.created_at,
  };
}
