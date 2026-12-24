import { type IdentityState } from '@jupiter/contracts';
import { type Pool } from 'pg';

import { type IdentityChannel } from './identity-repository.js';
import { IdentityService, type IdentityRuntimeView } from './identity-service.js';
import {
  SchedulingEventRepository,
  type SchedulingEventListResult,
} from './scheduling-event-repository.js';

/**
 * 调度状态与事件查询服务（tasks.md 4.2，Task 11）：只读取视图的语义组装层，路由层只做
 * 查询参数形状校验（与 Task 10 分层约定一致）。
 *
 * state 端点的合并规则（计划文档 Task 11 节逐字）：
 * - PG 登记 × Redis 运行态合并；channel / identity_id 过滤按 PG 登记值，state 过滤按
 *   Redis 运行态值（无 Redis 状态的身份 state=null，不匹配任何 state 过滤，但不被隐藏——
 *   无过滤查询照常返回，state/pod 为 null、inflight 为 0）。
 * - total 是过滤后总数（不含 limit/offset），服务端分页由 limit/offset 承担，页序取
 *   IdentityRepository.list 的 ORDER BY identity_id（确定性翻页）。
 *
 * 复用 IdentityService.listIdentities() 做合并而不是自建 IdentityStateStore：identity-state-store
 * 的装配约定是一个实例独占一条 Redis 连接（「不要让两个 store 实例共享同一连接」），
 * 路由装配里那条连接已交给 IdentityService 内部的 store；查询侧是纯读路径，复用同一
 * 读方法零成本且合并口径只有一处。池规模是坐席数量级（几十），全量合并后内存过滤的开销
 * 可忽略。读操作不入审计（与 Task 10 管理查询同口径）。
 *
 * last_error_class 语义（本服务裁定并在测试钉死）：取该身份最近一条 upstream/dispatch 类
 * 事件，从事件提取错误类；最近一条事件本身不带错误类（如成功回合的 dispatch_finished）
 * 则为 null——成功回合清空展示，「最后错误」反映当前故障而非历史遗留。upstream/dispatch
 * 类事件 kind 全集（identity 范围内携带上游错误信息的种类）：
 * - dispatch_finished：details.errorClass（分类器 UpstreamErrorKind，失败回合才有）；
 * - quota_exhausted / rate_limited_cooldown / upstream_unknown_429：details.classification
 *   （FaultHandler 落的分类，取值同为分类器 kind）。
 * dispatch_unavailable / sticky_rebind 不在内：前者发生在身份选定之前（identity_id 为空），
 * 后者是绑定变更审计，都不表达「该身份的上游错误」。
 *
 * 直查 SQL 的理由：SchedulingEventRepository.list 只支持单 kind 过滤且按 event_id 升序，
 * 「每身份最近一条多 kind 事件」需要 DISTINCT ON 窗口；按页批量一条 SQL 取回（只读、
 * 全参数化、表名列名固定），避免逐身份 × 逐 kind 的 N×M 次往返。事件只追加不更新，
 * event_id 单调递增，DESC 取首即最近一条。
 */

/** state 端点单行视图：PG 登记白名单字段 × Redis 运行态 × 最近错误类（无凭据引用列）。 */
export interface SchedulingStateRow {
  identityId: string;
  channel: IdentityChannel;
  state: IdentityState | null;
  pod: string | null;
  inflight: number;
  maxConcurrency: number;
  allowedModels: string[];
  cooldownUntil: Date | null;
  quotaExhausted: boolean;
  lastErrorClass: string | null;
}

export interface SchedulingStateQuery {
  identityId?: string;
  state?: IdentityState;
  channel?: string;
  limit: number;
  offset: number;
}

export interface SchedulingStatePage {
  identities: SchedulingStateRow[];
  /** 当前过滤条件下（不含 limit/offset）的匹配总数，供 console 分页器。 */
  total: number;
}

export interface SchedulingEventsQuery {
  identityId?: string;
  kind?: string;
  limit: number;
  offset: number;
}

export type SchedulingEventsPage = SchedulingEventListResult;

/** upstream/dispatch 类事件的 kind 全集（头注释「last_error_class 语义」）。 */
const UPSTREAM_DISPATCH_EVENT_KINDS: readonly string[] = [
  'dispatch_finished',
  'quota_exhausted',
  'rate_limited_cooldown',
  'upstream_unknown_429',
];

interface LastErrorRow {
  identity_id: string;
  kind: string;
  details: Record<string, unknown> | null;
}

/** 从事件提取错误类：dispatch_finished 取 errorClass，故障处置三种取 classification。 */
function errorClassFromEvent(kind: string, details: Record<string, unknown>): string | null {
  const raw = kind === 'dispatch_finished' ? details['errorClass'] : details['classification'];
  return typeof raw === 'string' && raw.length > 0 ? raw : null;
}

export class SchedulingQueryService {
  private readonly pool: Pool;
  private readonly identities: IdentityService;
  private readonly events: SchedulingEventRepository;

  constructor(deps: { pool: Pool; identities: IdentityService; events: SchedulingEventRepository }) {
    this.pool = deps.pool;
    this.identities = deps.identities;
    this.events = deps.events;
  }

  /**
   * 调度状态合并视图：过滤（PG 值 + Redis 值）→ 服务端分页 → 按页补 last_error_class。
   * last_error_class 只查当前页身份，翻页不放大事件表扫描。
   */
  async listSchedulingState(query: SchedulingStateQuery): Promise<SchedulingStatePage> {
    const views = await this.identities.listIdentities();
    const filtered = views.filter(
      (view) =>
        (query.identityId === undefined || view.record.identityId === query.identityId) &&
        (query.channel === undefined || view.record.channel === query.channel) &&
        (query.state === undefined || view.state === query.state)
    );
    const page = filtered.slice(query.offset, query.offset + query.limit);
    const lastErrorClasses = await this.loadLastErrorClasses(
      page.map((view) => view.record.identityId)
    );
    return {
      identities: page.map((view) => this.toStateRow(view, lastErrorClasses.get(view.record.identityId) ?? null)),
      total: filtered.length,
    };
  }

  /** 调度事件台账：identity_id / kind 精确过滤 + limit/offset 分页（total 恒全量计数）。 */
  async listSchedulingEvents(query: SchedulingEventsQuery): Promise<SchedulingEventsPage> {
    return this.events.list({
      identityId: query.identityId,
      kind: query.kind,
      limit: query.limit,
      offset: query.offset,
    });
  }

  /** PG 登记行 + Redis 运行态 → state 行视图（白名单逐字段挑选，凭据引用不出本层）。 */
  private toStateRow(view: IdentityRuntimeView, lastErrorClass: string | null): SchedulingStateRow {
    const record = view.record;
    return {
      identityId: record.identityId,
      channel: record.channel,
      state: view.state,
      pod: view.pod,
      inflight: view.inflight,
      maxConcurrency: record.maxConcurrency,
      allowedModels: record.allowedModels,
      cooldownUntil: record.cooldownUntil,
      quotaExhausted: record.quotaExhausted,
      lastErrorClass,
    };
  }

  /**
   * 按页批量取「最近一条 upstream/dispatch 类事件」的错误类：DISTINCT ON (identity_id)
   * 配 ORDER BY identity_id, event_id DESC 每身份留最近一条。查无事件的身份不在结果里，
   * 由调用方以 null 兜底（Map 预填）。
   */
  private async loadLastErrorClasses(identityIds: string[]): Promise<Map<string, string | null>> {
    const result = new Map<string, string | null>();
    for (const identityId of identityIds) result.set(identityId, null);
    if (identityIds.length === 0) return result;
    const { rows } = await this.pool.query<LastErrorRow>(
      `SELECT DISTINCT ON (identity_id) identity_id, kind, details
       FROM scheduling_events
       WHERE identity_id = ANY($1::text[]) AND kind = ANY($2::text[])
       ORDER BY identity_id, event_id DESC`,
      [identityIds, [...UPSTREAM_DISPATCH_EVENT_KINDS]]
    );
    for (const row of rows) {
      result.set(row.identity_id, errorClassFromEvent(row.kind, row.details ?? {}));
    }
    return result;
  }
}
