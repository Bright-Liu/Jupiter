import type { QueryRunner } from '../db/client.js';

/** capacity_drains.scope 的取值集合，由库层 CHECK 约束保证，读取时收窄即可。 */
export type DrainScope = 'identity' | 'pod';

/**
 * capacity_drains.status 的取值集合：draining 为库层默认，终结允许 completed / timeout /
 * cancelled（管理员取消，complete-capacity-runtime 组2）。CHECK 由迁移 20261228000001 扩值。
 */
export type DrainStatus = 'draining' | 'completed' | 'timeout' | 'cancelled';

/** capacity_drains 表的完整读取形态（字段名 camelCase 化）。 */
export interface CapacityDrainRecord {
  drainId: number;
  scope: DrainScope;
  targetId: string;
  reason: string;
  requestedBy: string;
  requestedAt: Date;
  deadlineAt: Date | null;
  finishedAt: Date | null;
  status: DrainStatus;
}

/** create 输入：status 由库层默认 'draining'，drain_id / requested_at 由库层分配。 */
export interface CapacityDrainCreateInput {
  scope: DrainScope;
  targetId: string;
  reason: string;
  requestedBy: string;
  deadlineAt: Date | null;
}

const DRAIN_COLUMNS =
  'drain_id, scope, target_id, reason, requested_by, requested_at, deadline_at, finished_at, status';

interface DrainRow {
  drain_id: string;
  scope: string;
  target_id: string;
  reason: string;
  requested_by: string;
  requested_at: Date;
  deadline_at: Date | null;
  finished_at: Date | null;
  status: string;
}

/** scope / status 取值由表上的 CHECK 约束保证，读取时收窄即可；pg 把 int8（bigserial）以字符串返回，转 number 安全。 */
function toDrain(row: DrainRow): CapacityDrainRecord {
  return {
    drainId: Number(row.drain_id),
    scope: row.scope as DrainScope,
    targetId: row.target_id,
    reason: row.reason,
    requestedBy: row.requested_by,
    requestedAt: row.requested_at,
    deadlineAt: row.deadline_at,
    finishedAt: row.finished_at,
    status: row.status as DrainStatus,
  };
}

/**
 * capacity_drains（排空任务留痕）的数据访问。
 * 所有 SQL 参数化，表名依赖连接池固定在 seat_control 的 search_path。
 * 任务行不物理删除：终结后保留原行作审计依据（与 scheduling 侧事件流同口径）。
 */
export class CapacityDrainRepository {
  constructor(private readonly runner: QueryRunner) {}

  /** 创建排空任务：status 走库层默认 'draining'，requested_at 由库层 now() 统一时钟。 */
  async create(input: CapacityDrainCreateInput): Promise<CapacityDrainRecord> {
    const result = await this.runner.query<DrainRow>(
      `INSERT INTO capacity_drains
         (scope, target_id, reason, requested_by, deadline_at)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING ${DRAIN_COLUMNS}`,
      [input.scope, input.targetId, input.reason, input.requestedBy, input.deadlineAt]
    );
    const row = result.rows[0];
    if (!row) throw new Error('capacity_drains insert returned no row');
    return toDrain(row);
  }

  async findById(drainId: number): Promise<CapacityDrainRecord | null> {
    const result = await this.runner.query<DrainRow>(
      `SELECT ${DRAIN_COLUMNS} FROM capacity_drains WHERE drain_id = $1`,
      [drainId]
    );
    const row = result.rows[0];
    return row ? toDrain(row) : null;
  }

  async list(): Promise<CapacityDrainRecord[]> {
    const result = await this.runner.query<DrainRow>(
      `SELECT ${DRAIN_COLUMNS} FROM capacity_drains ORDER BY drain_id`
    );
    return result.rows.map(toDrain);
  }

  /**
   * 同 target 的活跃（draining）排空任务：活跃去重预检专用（complete-capacity-runtime
   * tasks 2.3）。status='draining' 的行由 partial unique index 保证同 target 至多一条，
   * ORDER BY drain_id LIMIT 1 只是对该不变量的确定性表达。
   */
  async findActiveByTarget(scope: DrainScope, targetId: string): Promise<CapacityDrainRecord | null> {
    const result = await this.runner.query<DrainRow>(
      `SELECT ${DRAIN_COLUMNS} FROM capacity_drains
       WHERE scope = $1 AND target_id = $2 AND status = 'draining'
       ORDER BY drain_id
       LIMIT 1`,
      [scope, targetId]
    );
    const row = result.rows[0];
    return row ? toDrain(row) : null;
  }

  /**
   * 取消排空任务：WHERE 带 status='draining' 守卫的条件 UPDATE——completed/timeout 行
   * 匹配 0 行（返回 null，不可取消），并发取消/终结下仅一方生效（与 finish 同模式）。
   * finished_at 记取消时刻，任务行保留作审计依据。
   */
  async cancel(drainId: number, finishedAt: Date): Promise<CapacityDrainRecord | null> {
    const result = await this.runner.query<DrainRow>(
      `UPDATE capacity_drains
       SET status = 'cancelled', finished_at = $2
       WHERE drain_id = $1 AND status = 'draining'
       RETURNING ${DRAIN_COLUMNS}`,
      [drainId, finishedAt]
    );
    const row = result.rows[0];
    return row ? toDrain(row) : null;
  }

  /**
   * 终结排空任务：WHERE 带 status='draining' 条件，已完成/已超时/已取消的任务不再被二次终结，
   * 并发下仅一方生效（另一方的 UPDATE 匹配 0 行，返回 null）。
   */
  async finish(
    drainId: number,
    status: 'completed' | 'timeout',
    finishedAt: Date
  ): Promise<CapacityDrainRecord | null> {
    const result = await this.runner.query<DrainRow>(
      `UPDATE capacity_drains
       SET status = $2, finished_at = $3
       WHERE drain_id = $1 AND status = 'draining'
       RETURNING ${DRAIN_COLUMNS}`,
      [drainId, status, finishedAt]
    );
    const row = result.rows[0];
    return row ? toDrain(row) : null;
  }

  /**
   * 近期已完成身份排空计数（complete-capacity-runtime tasks 4.3，design D6）：
   * turnover 评估的真实数据源——只数 scope='identity' 且 finished_at 落在窗口内的
   * completed 行。pg 的 count(*) 以字符串返回，转 number 安全（int8 计数）。
   */
  async countCompletedIdentitySince(since: Date): Promise<number> {
    const result = await this.runner.query<{ count: string }>(
      `SELECT count(*) AS count FROM capacity_drains
       WHERE scope = 'identity' AND status = 'completed' AND finished_at >= $1`,
      [since]
    );
    const row = result.rows[0];
    return row ? Number(row.count) : 0;
  }
}
