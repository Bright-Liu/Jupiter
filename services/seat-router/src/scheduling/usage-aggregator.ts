/**
 * 调度侧台账用量聚合只读适配器（add-seat-pool-scheduling tasks 6.1）。
 *
 * 目标：把 seat-ledger 的按身份用量聚合（`GET /ledger/v1/aggregate/identities`，
 * daily/weekly 两表 UNION，缺省近 7 天）接入调度侧，供 tasks 5.6 的「近 7 天日池
 * 次数与周池用量归一化、共享储备百分位排序和均衡出票」消费。design.md 裁定：
 * 均衡只影响新身份顺序、不用于实时并发保护（实时占用以 Redis 为准），因此本
 * 适配器是纯读面，不参与派发热路径，失败也不得影响派发。
 *
 * 装配注记：5.6（BLOCKED-ON-E3/E8）是唯一消费方。本文件先交付端口 + HTTP 适配器
 * 与契约测试；装配点随 5.6 落地（避免构造后无人消费的死装配）。鉴权用 seat-ledger
 * 的 admin Bearer 令牌（requireAnyAdmin；caller key 与 ops 令牌按 ledger 侧语义
 * 一律 403，不进服务间读面）。
 *
 * 错误语义：网络失败/超时/非 2xx 统一折算为 SchedulingUsageUnavailableError
 * （带 HTTP 状态码位），消息只含状态码与端点路径，绝不含令牌与连接串——消费方
 * （5.6）按「聚合不可用 → 退回确定性排序」降级，不重试风暴。
 *
 * 连接纪律：无长连接；每次查询一个短生命周期请求（AbortSignal.timeout），
 * fetchImpl 可注入（测试桩）；本模块不持有跨查询状态。
 */

/** seat-ledger 聚合查询路径（与服务端路由字面量一致，测试钉住）。 */
export const LEDGER_AGGREGATE_IDENTITIES_PATH = '/ledger/v1/aggregate/identities';

/** 聚合行（服务端 snake_case 原样透传；token 列为 bigint ::text 的字符串形态）。 */
export interface LedgerIdentityUsageItem {
  identity_id: string;
  ledger_kind: 'daily' | 'weekly';
  /** 聚合窗口起点（ISO 8601；daily 为自然日零点、weekly 为周一起点，UTC）。 */
  window_start: string;
  model: string;
  attempt_count: number;
  success_count: number;
  failed_count: number;
  status_429_count: number;
  status_403_count: number;
  prompt_tokens: string;
  candidates_tokens: string;
  thoughts_tokens: string;
  cached_tokens: string;
  total_tokens: string;
}

/** 查询条件（camelCase 入参，适配器负责映射为服务端 snake_case 查询串）。 */
export interface IdentityUsageQuery {
  /** 单身份过滤；缺省查全池（分页兜底）。 */
  identityId?: string;
  /** 窗口种类；缺省 daily+weekly 都查。 */
  kinds?: ReadonlyArray<'daily' | 'weekly'>;
  /** 窗口起点（含）；缺省由服务端取近 7 天。 */
  since?: string;
  /** 窗口终点（含）；缺省由服务端取近 7 天。 */
  until?: string;
  /** 页码（服务端默认 1）。 */
  page?: number;
  /** 页大小（服务端默认 20、上限 100）。 */
  pageSize?: number;
}

export interface IdentityUsagePageResult {
  items: LedgerIdentityUsageItem[];
  total: number;
  page: number;
  pageSize: number;
}

/** 聚合读面端口（5.6 消费方依赖本结构面，测试可桩）。 */
export interface SchedulingUsageAggregator {
  queryIdentityUsage(query: IdentityUsageQuery): Promise<IdentityUsagePageResult>;
}

/** 聚合不可用（网络失败/超时/非 2xx）；status 为 HTTP 状态码（网络层失败时 undefined）。 */
export class SchedulingUsageUnavailableError extends Error {
  readonly status?: number;

  constructor(message: string, status?: number) {
    super(message);
    this.name = 'SchedulingUsageUnavailableError';
    this.status = status;
  }
}

/** 构造适配器的最小依赖。 */
export interface LedgerUsageAggregatorDeps {
  /** seat-ledger 基址（如 http://seat-ledger.jupiter.svc.cluster.local:3000），不带尾斜杠。 */
  baseUrl: string;
  /** seat-ledger admin Bearer 令牌（requireAnyAdmin）；只内存持有，不打日志。 */
  adminToken: string;
  /** 单次查询超时毫秒，默认 5000。 */
  timeoutMs?: number;
  /** fetch 实现；缺省全局 fetch（测试注入桩）。 */
  fetchImpl?: typeof fetch;
}

export class LedgerUsageAggregator implements SchedulingUsageAggregator {
  private readonly baseUrl: string;
  private readonly adminToken: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(deps: LedgerUsageAggregatorDeps) {
    this.baseUrl = deps.baseUrl.replace(/\/+$/, '');
    this.adminToken = deps.adminToken;
    this.timeoutMs = deps.timeoutMs ?? 5_000;
    this.fetchImpl = deps.fetchImpl ?? fetch;
  }

  async queryIdentityUsage(query: IdentityUsageQuery = {}): Promise<IdentityUsagePageResult> {
    const params = new URLSearchParams();
    if (query.identityId !== undefined) params.set('identity_id', query.identityId);
    if (query.kinds !== undefined && query.kinds.length > 0) params.set('kinds', query.kinds.join(','));
    if (query.since !== undefined) params.set('since', query.since);
    if (query.until !== undefined) params.set('until', query.until);
    if (query.page !== undefined) params.set('page', String(query.page));
    if (query.pageSize !== undefined) params.set('page_size', String(query.pageSize));
    const qs = params.toString();

    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${LEDGER_AGGREGATE_IDENTITIES_PATH}${qs ? `?${qs}` : ''}`, {
        method: 'GET',
        headers: { authorization: `Bearer ${this.adminToken}` },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      // 网络层失败（含超时）：折算为不可用，消息不含 URL 查询串与令牌。
      throw new SchedulingUsageUnavailableError(
        `ledger aggregate request failed: ${error instanceof Error ? error.name : 'unknown error'}`
      );
    }
    if (!response.ok) {
      throw new SchedulingUsageUnavailableError(
        `ledger aggregate responded ${response.status}`,
        response.status
      );
    }
    const body = (await response.json()) as {
      items?: LedgerIdentityUsageItem[];
      total?: number;
      page?: number;
      page_size?: number;
    };
    return {
      items: Array.isArray(body.items) ? body.items : [],
      total: typeof body.total === 'number' ? body.total : 0,
      page: typeof body.page === 'number' ? body.page : 1,
      pageSize: typeof body.page_size === 'number' ? body.page_size : 20,
    };
  }
}
