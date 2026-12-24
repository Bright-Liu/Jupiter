import { type QueryRunner } from '../db/client.js';
import { type SchedulingEventRecord } from '../scheduling/scheduling-event-repository.js';

/**
 * 容量侧对 scheduling_events 的只读访问（SELECT 复用，不建新表）：
 * 容量事件与调度事件共用一条只追加事件流，kind 取值见 ./capacity-events.js 的
 * CAPACITY_EVENT_KINDS。只提供读，追加仍走 SchedulingEventRepository。
 */

export interface CapacityEventListQuery {
  limit: number;
  offset: number;
}

export interface CapacityEventListResult {
  events: SchedulingEventRecord[];
  /** 当前 kinds 过滤条件下（不含 limit/offset）的匹配总数，供分页器算页数。 */
  total: number;
}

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

/**
 * 行映射与 scheduling-event-repository 的 toEvent 一致（该模块内部私有，不跨模块导出）；
 * pg 把 int8（bigserial）以字符串返回；事件序号实际量级远小于 2^53，转 number 安全。
 */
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
 * scheduling_events 的只读容量视图。kinds 数组经 $n 参数占位交给 ANY()，绝不拼接进 SQL 文本；
 * 表名依赖连接池固定在 seat_control 的 search_path。
 */
export class CapacityEventRepository {
  constructor(private readonly runner: QueryRunner) {}

  /** 按 kind 集合分页读取容量事件，新事件在前（event_id 倒序），total 为过滤全集条数。 */
  async listByKinds(
    kinds: readonly string[],
    q: CapacityEventListQuery
  ): Promise<CapacityEventListResult> {
    const totalResult = await this.runner.query<{ count: string }>(
      `SELECT count(*) AS count FROM scheduling_events WHERE kind = ANY($1)`,
      [[...kinds]]
    );
    const pageResult = await this.runner.query<EventRow>(
      `SELECT ${EVENT_COLUMNS} FROM scheduling_events
       WHERE kind = ANY($1)
       ORDER BY event_id DESC
       LIMIT $2 OFFSET $3`,
      [[...kinds], q.limit, q.offset]
    );
    return { events: pageResult.rows.map(toEvent), total: Number(totalResult.rows[0]?.count ?? 0) };
  }

  /** 统计 since（含）之后指定 kind 集合的事件条数（容量预算/频控的计数来源）。 */
  async countByKindsSince(kinds: readonly string[], since: Date): Promise<number> {
    const result = await this.runner.query<{ count: string }>(
      `SELECT count(*) AS count FROM scheduling_events WHERE kind = ANY($1) AND ts >= $2`,
      [[...kinds], since]
    );
    return Number(result.rows[0]?.count ?? 0);
  }
}
