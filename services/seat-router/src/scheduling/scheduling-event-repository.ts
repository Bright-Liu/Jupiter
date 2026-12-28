import { type QueryRunner } from '../db/client.js';

/** scheduling_events 表的完整读取形态（字段名 camelCase 化）。 */
export interface SchedulingEventRecord {
  eventId: number;
  ts: Date;
  identityId: string | null;
  callerId: string | null;
  kind: string;
  reason: string | null;
  correlationId: string | null;
  actor: string | null;
  sourceIp: string | null;
  beforeState: string | null;
  afterState: string | null;
  details: Record<string, unknown>;
}

/** append 允许写入的字段；event_id 与 ts 由库层分配（bigserial / now()），不可指定。 */
export interface SchedulingEventInput {
  identityId?: string;
  callerId?: string;
  kind: string;
  reason?: string;
  correlationId?: string;
  actor?: string;
  sourceIp?: string;
  beforeState?: string;
  afterState?: string;
  details?: Record<string, unknown>;
}

/** list 查询：identityId / kind 可选过滤，limit / offset 必填分页。 */
export interface SchedulingEventListQuery {
  identityId?: string;
  kind?: string;
  limit: number;
  offset: number;
}

export interface SchedulingEventListResult {
  events: SchedulingEventRecord[];
  /** 当前过滤条件下（不含 limit/offset）的匹配总数，供分页器算页数。 */
  total: number;
}

/** list 过滤白名单：camelCase 查询字段 → 数据库列名。SQL 的 WHERE 段只从这里生成。 */
const EVENT_FILTER_COLUMNS = {
  identityId: 'identity_id',
  kind: 'kind',
} as const;

const EVENT_COLUMNS =
  'event_id, ts, identity_id, caller_id, kind, reason, correlation_id, actor, source_ip, before_state, after_state, details';

interface EventRow {
  event_id: string;
  ts: Date;
  identity_id: string | null;
  caller_id: string | null;
  kind: string;
  reason: string | null;
  correlation_id: string | null;
  actor: string | null;
  source_ip: string | null;
  before_state: string | null;
  after_state: string | null;
  details: Record<string, unknown>;
}

/** pg 把 int8（bigserial）以字符串返回；事件序号实际量级远小于 2^53，转 number 安全。 */
function toEvent(row: EventRow): SchedulingEventRecord {
  return {
    eventId: Number(row.event_id),
    ts: row.ts,
    identityId: row.identity_id,
    callerId: row.caller_id,
    kind: row.kind,
    reason: row.reason,
    correlationId: row.correlation_id,
    actor: row.actor,
    sourceIp: row.source_ip,
    beforeState: row.before_state,
    afterState: row.after_state,
    details: row.details,
  };
}

/**
 * scheduling_events 的数据访问（append + list + 保留期清理；不提供通用 update/delete）。
 * 所有 SQL 参数化，过滤列名来自固定白名单映射，表名依赖连接池固定在 seat_control 的 search_path。
 * details 的形状校验归应用层 zod（各 kind 有自己的 schema），仓库层只管持久化往返。
 */
export class SchedulingEventRepository {
  constructor(private readonly runner: QueryRunner) {}

  async append(input: SchedulingEventInput): Promise<void> {
    await this.runner.query(
      `INSERT INTO scheduling_events
         (identity_id, caller_id, kind, reason, correlation_id, actor, source_ip,
          before_state, after_state, details)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        input.identityId ?? null,
        input.callerId ?? null,
        input.kind,
        input.reason ?? null,
        input.correlationId ?? null,
        input.actor ?? null,
        input.sourceIp ?? null,
        input.beforeState ?? null,
        input.afterState ?? null,
        input.details ?? {},
      ]
    );
  }

  async list(query: SchedulingEventListQuery): Promise<SchedulingEventListResult> {
    // 过滤列名逐一从白名单映射取，过滤值全部参数化；limit/offset 不是过滤键，不进 WHERE。
    const filters: string[] = [];
    const values: unknown[] = [];
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || !Object.hasOwn(EVENT_FILTER_COLUMNS, key)) continue;
      const column: string = EVENT_FILTER_COLUMNS[key as keyof typeof EVENT_FILTER_COLUMNS];
      values.push(value);
      filters.push(`${column} = $${values.length}`);
    }
    const whereClause = filters.length > 0 ? `WHERE ${filters.join(' AND ')}` : '';

    const totalResult = await this.runner.query<{ count: string }>(
      `SELECT count(*) AS count FROM scheduling_events ${whereClause}`,
      values
    );
    const pageResult = await this.runner.query<EventRow>(
      `SELECT ${EVENT_COLUMNS} FROM scheduling_events ${whereClause}
       ORDER BY event_id
       LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
      [...values, query.limit, query.offset]
    );
    return { events: pageResult.rows.map(toEvent), total: Number(totalResult.rows[0]?.count ?? 0) };
  }

  /**
   * 保留期分批清理（harden-dispatch-state-machine D6 / tasks.md 9.2）：删除 ts 早于
   * cutoff 的事件行，单批上限 batchSize，循环到本批删除 0 行为止。SQL 参数化、列名
   * 与表名固定，不接受调用方传表名/SQL 片段；append/list 语义不变。
   * 子查询按 event_id 排序定界（idx_scheduling_events 主键序），DELETE 走 IN 子查询，
   * 分批限锁避免长事务。返回总删除行数与批次数，供指标与结构化日志消费。
   */
  async pruneExpiredEvents(input: { cutoff: Date; batchSize: number }): Promise<{ deleted: number; batches: number }> {
    const { cutoff, batchSize } = input;
    let deleted = 0;
    let batches = 0;
    for (;;) {
      const result = await this.runner.query<{ event_id: string }>(
        `DELETE FROM scheduling_events
         WHERE event_id IN (
           SELECT event_id FROM scheduling_events WHERE ts < $1 ORDER BY event_id LIMIT $2
         ) RETURNING event_id`,
        [cutoff, batchSize]
      );
      batches += 1;
      const rowsInBatch = result.rows.length;
      deleted += rowsInBatch;
      if (rowsInBatch < batchSize) break;
    }
    return { deleted, batches };
  }
}
