/**
 * 各页面数据接口（design.md D3）。
 *
 * api/ 只定义类型与取数管道；mock 实现由各页面目录提供并注册（fixtures 在
 * pages/<页>/ 内自持，api/ 目录在骨架任务后冻结）。类型对齐 shared/contracts：
 * - 坐席身份状态用 IdentityState（七态枚举）与 IDENTITY_STATE_LABELS 展示名；
 * - 台账与请求监控的记录行直接用 LedgerEvent（channel1/channel2 判别联合）；
 * - 错误提示语义用错误码目录（error-codes）。
 */
import type { IdentityState, LedgerEvent } from '@jupiter/contracts';

/** 徽标配色（对应原型 .b-* class）。 */
export type BadgeTone = 'cold' | 'warm' | 'busy' | 'cool' | 'frozen' | 'reserve' | 'cd' | 'locked';

/** 进度条配色（对应原型 .bar i.ok/.warn/.bad/.res）。 */
export type BarTone = 'ok' | 'warn' | 'bad' | 'res';

/** 告警级别（对应原型 .lv-* class）。 */
export type AlertLevel = 'info' | 'warn' | 'high' | 'crit';

/** 统计卡数字项。 */
export interface StatItem {
  value: string;
  sub: string;
  /** 数字强调色：默认主题色。 */
  numTone?: 'ok' | 'warn' | 'bad';
}

// ---------- 总览 ----------

export interface OverviewData {
  runShape: {
    reserve: number;
    active: number;
    slots: number;
    cooldown: number;
    frozen: number;
    dailyActive: number;
    dailyExhausted: number;
  };
  keyNumbers: StatItem[];
  forecast: { label: string; covered: boolean; today: boolean }[];
  podRows: {
    pod: string;
    slots: number;
    busy: number;
    warm: number;
    cold: number;
    rateLimited: number;
    memory: string;
  }[];
  admission: { code: string; content: string; status: string; tone: BadgeTone }[];
}

// ---------- 坐席池 ----------

export interface ActiveIdentityRow {
  id: string;
  pod: string;
  slot: string;
  state: IdentityState;
  /** 本周额度（美元）。 */
  weekUsedUsd: number;
  weekCapUsd: number;
  /** 5 小时桶待 E3 确认，确认前不显示数值。 */
  hourlyBucketKnown: boolean;
  durationMinutes: number;
  sessions: number;
  rate429: number;
  verdict: string;
  verdictTone: BadgeTone;
  action: 'swap' | 'wait-exit' | 'release';
}

export interface DailyPoolRow {
  id: string;
  used: number;
  cap: number;
  sessions: number;
  rate429: number;
  status: string;
  statusTone: BadgeTone;
  recovery: string;
}

export interface ReserveRow {
  id: string;
  kind: string;
  dept: string;
  licenseExpiry: string;
  licenseExpiring: boolean;
  lastCooldownEnd: string;
  exhaustedCycles: number;
  warmup: string;
  warmupTone: BadgeTone;
  tags: string[];
}

export interface CooldownRow {
  id: string;
  exitedAt: string;
  reason: string;
  consumedUsd: string;
  cooldownUntil: string;
  remaining: string;
  /** CD 来源：official=官方 reset_time；fallback=退出时刻 + 7 天兜底。 */
  cdSource: 'official' | 'fallback';
  status: string;
  statusTone: BadgeTone;
}

export interface FrozenRow {
  id: string;
  type: 'tos' | 'admin';
  triggeredAt: string;
  reason: string;
  credentialVolume: string;
  googleSession: string;
}

export interface LifecycleCycle {
  period: string;
  loginAt: string;
  duration: string;
  consumedUsd: string;
  exitReason: string;
  cdUntil: string;
  warmup: string;
}

export interface PoolData {
  active: ActiveIdentityRow[];
  dailyPool: DailyPoolRow[];
  reserve: ReserveRow[];
  cooldown: CooldownRow[];
  frozen: FrozenRow[];
  lifecycle: {
    identityId: string;
    cycles: LifecycleCycle[];
    cdDistribution: { until: string; count: number; meaning: string }[];
    /** 冷却截止全部落在同一时刻＝按项目算的信号。 */
    uniformCdSignal: boolean;
  };
}

// ---------- 调度策略（固定参照表不分页，派单理由列表分页） ----------

export interface PolicyData {
  mode: 'rotation' | 'resident';
  rotationParams: [string, string][];
  residentParams: [string, string][];
  channel1Params: [string, string][];
  unifiedParams: [string, string][];
  signals: {
    key: 'A' | 'B' | 'C';
    title: string;
    badge: string;
    items: [string, string][];
    action: string;
    cardTone: 'warn' | 'ok' | 'bad';
  }[];
  rate429Rows: { type: string; identify: string; handling: string; relation: string }[];
  cooldownRules: [string, string][];
  e3Decisions: { conclusion: string; strategy: string; strategyTone: BadgeTone; signal: string }[];
  dispatchReasons: {
    time: string;
    session: string;
    identity: string;
    score: string;
    rejected: string;
  }[];
}

// ---------- 容量与弹性 ----------

export interface AdjustRuleRow {
  signal: string;
  current: string;
  currentTone?: 'warn' | 'bad' | 'ok';
  scaleUp: string;
  scaleDown: string;
  duration: string;
  action: string;
  actionTone: BadgeTone;
}

export interface CapacityData {
  controls: {
    activeTarget: number;
    hardCap: number;
    hourlyLoginLimit: number;
    loggedInThisHour: number;
    loginFailed: number;
    stepAndCooldown: string;
  };
  suggestion: { headline: string; basis: string };
  pressure: StatItem[];
  dailyPoolStats: StatItem[];
  adjustRules: AdjustRuleRow[];
  draining: {
    identity: string;
    inflight: number;
    stickyBindings: number;
    status: string;
    statusTone: BadgeTone;
    canExit: boolean;
  }[];
  changeLog: {
    time: string;
    trigger: string;
    change: string;
    sessionImpact: string;
    result: string;
    resultTone: BadgeTone;
  }[];
}

// ---------- 通道与模型 ----------

export interface ChannelsData {
  channels: {
    key: 'c1' | 'c2';
    tag: string;
    prefix: string;
    upstream: string;
    impl: string;
    identity: string;
    metering: string;
    capacity: string;
  }[];
  modelCatalog: {
    name: string;
    channel: string;
    upstreamModel: string;
    billing: string;
    note: string;
  }[];
  paygEnabled: boolean;
}

// ---------- 台账 ----------

export interface ByModelRow {
  model: string;
  turns: number;
  tokens: string;
  sharePct: number;
  usd: string;
}

export interface ByCallerRow {
  callerId: string;
  turns: number;
  tokens: string;
  sharePct: string;
  limit: string;
}

export interface BySeatRow {
  identityId: string;
  period: string;
  turns: number;
  tokens: string;
  usd: string;
  /** 占周上限百分比（0-100）。 */
  sharePct: number;
  duration: string;
  exitReason: string;
}

export interface LedgerPageData {
  /** 上游请求台账：直接使用 contracts 台账事件类型。 */
  events: LedgerEvent[];
  byModel: ByModelRow[];
  byCaller: ByCallerRow[];
  /** 按坐席身份聚合（轮换策略核心视图）。 */
  bySeat: BySeatRow[];
  reconcile: {
    official: [string, string][];
    newapi: { callerId: string; channelReq: number; received: number; diff: string }[];
  };
  pricing: {
    model: string;
    prompt: string;
    candidates: string;
    thoughts: string;
    cached: string;
    source: string;
  }[];
}

// ---------- 请求监控 ----------

export interface RequestsPageData {
  /** 请求级明细：一次上游尝试一条台账事件（contracts 语义）。 */
  attempts: LedgerEvent[];
}

// ---------- 告警与熔断 ----------

export interface AlertsData {
  breaker: {
    active: boolean;
    channel: string;
    reason: string;
    identity: string;
    time: string;
  };
  /** 403 四分类：固定参照表，不分页。 */
  f403: {
    type: string;
    identify: string;
    handling: string;
    recovery: string;
    weekly: string;
  }[];
  rules: {
    name: string;
    condition: string;
    level: AlertLevel;
    action: string;
    mode: string;
    modeTone: BadgeTone;
  }[];
  events: { time: string; level: AlertLevel; text: string; action: string }[];
  observability: StatItem[];
}

// ---------- 接入方与 APIKey ----------
//
// 记录形态对齐 shared/contracts/openapi/admin-api.yaml：snake_case 响应在
// api/admin-client.ts 转成 camelCase，这里用的就是转换后的字段名。
// mock 与 live 两种数据源都产出同一组类型，页面只认类型、不认数据源（design.md D3）。

/** key 状态：active 有效，revoked 已吊销。pending-revoke 只在 mock 里出现，表示轮换窗口内待吊销的旧 key。 */
export type CallerKeyStatus = 'active' | 'pending-revoke' | 'revoked';

export interface CallerKeyRecord {
  keyId: string;
  /** 展示前缀，如 sk-seat-Ab3dEf9x。不含明文。 */
  prefix: string;
  status: CallerKeyStatus;
  /** 创建时间（展示用）。 */
  createdAt: string;
  /** 最近使用（展示用）。 */
  lastUsed: string;
  /** 过期时刻（ISO 8601）；null 表示永不过期。 */
  expiresAt: string | null;
}

export interface CallerRecord {
  callerId: string;
  /** 显示名称（管理 API 字段 display_name）。 */
  displayName: string;
  /** 负责人（管理 API 字段 owner）。 */
  owner: string;
  keys: CallerKeyRecord[];
  /** 模型授权列表：精确模型名或以 * 结尾的前缀。空列表表示全部拒绝。 */
  allowedModels: string[];
  /** 每分钟请求数上限（管理 API 字段 rpm_limit）。 */
  rpm: number;
  /** 并发回合数上限（管理 API 字段 max_concurrency）。 */
  concurrency: number;
  /** 来源 IP 白名单（精确 IP 或 CIDR）。空数组表示不限制。 */
  allowedCidrs: string[];
  enabled: boolean;
  /** 最近一次使用时间（展示用）；名下 key 从未使用时为 undefined。 */
  lastUsed?: string;
  /** 仅 mock 演示用：New API 实例地址。管理 API 没有这个字段。 */
  instanceUrl?: string;
  /**
   * 以下三个是流量指标，管理 API 不提供。live 模式下为 undefined，
   * 页面显示占位而不伪造数字，待台账 change 接线后补齐。
   */
  todayRequests?: number;
  rejected429?: number;
  rejected401?: number;
}

/** 管理操作审计事件（管理 API GET /admin/v1/audit 的一行）。 */
export interface AdminAuditRecord {
  auditId: string;
  /** 操作者标识（角色加 token 摘要前 8 位），不含凭证本体。 */
  actor: string;
  actorRole: string;
  /** 已知取值：caller.create、caller.update、key.create、key.revoke。 */
  action: string;
  callerId: string | null;
  keyId: string | null;
  correlationId: string | null;
  sourceIp: string | null;
  createdAt: string;
}

export interface CallersPageData {
  stats: {
    instances: number;
    activeKeys: number;
    /** 今日上游请求数；管理 API 不提供时为 undefined。 */
    todayRequests?: number;
    /** 因接入方限流或鉴权被拒的请求数；管理 API 不提供时为 undefined。 */
    rejected?: number;
  };
  callers: CallerRecord[];
  /**
   * 管理操作审计。live 且 admin 角色时为事件列表；live 且 ops 角色时为 null，
   * 因为审计查询仅 admin 可用；mock 不产生审计，为 undefined。
   */
  audit?: AdminAuditRecord[] | null;
}

/** key 状态中文展示名。 */
export const CALLER_KEY_STATUS_LABELS: Record<CallerKeyStatus, string> = {
  active: '有效',
  'pending-revoke': '待吊销',
  revoked: '已吊销',
};

/** 接入方创建与编辑共用的字段，名称与契约的 CreateCallerInput 一致（camelCase）。 */
export interface CallerInput {
  displayName: string;
  owner: string;
  modelPatterns: string[];
  rpmLimit: number;
  maxConcurrency: number;
  allowedCidrs: string[];
}

/** 签发 key 的入参：expiresAt 可省略（永不过期），给出时为带时区的未来时刻。 */
export interface IssueKeyInput {
  expiresAt?: string;
}

/** 签发 key 的一次性结果。secret 只在返回值出现一次，页面只把它渲染进一次性区域。 */
export interface IssuedKey {
  keyId: string;
  prefix: string;
  secret: string;
  expiresAt: string | null;
}

/**
 * 接入方页的写操作集。mock 与 live 各提供一份实现，页面按当前数据源选用，
 * 不直接依赖任何一端。
 */
export interface CallersActions {
  /** 创建接入方并生成第一把 key。 */
  createCaller: (callerId: string, input: CallerInput, key: IssueKeyInput) => Promise<IssuedKey>;
  /** 编辑接入方的名称、负责人、模型授权、限额与白名单。 */
  updateCaller: (callerId: string, input: CallerInput) => Promise<void>;
  /** 启用或停用接入方。停用后该接入方的请求在准入层被拒。 */
  setCallerEnabled: (callerId: string, enabled: boolean) => Promise<void>;
  /** 为既有接入方签发一把新 key，即轮换的第一步。 */
  issueKey: (callerId: string, key: IssueKeyInput) => Promise<IssuedKey>;
  /** 吊销 key。单向操作，吊销后不可恢复。 */
  revokeKey: (callerId: string, keyId: string) => Promise<void>;
}

// ---------- 台账数据集（add-console-ledger-live） ----------
//
// seat-ledger（services/seat-ledger，直查 seat_ledger 库的台账查询服务）的
// /ledger/v1 响应是 snake_case，api/ledger-client.ts 在边界处转成这里的
// camelCase。列形态与投影源码逐列对齐：bigint 列（token 与对账数值列）线
// 格式是字符串，integer 计数列是数字，timestamptz 列是 ISO 字符串。
// 台账明细行不用 contracts 的 LedgerEvent（缺 attempt_id/new_api_request_id
// 等列且 status 枚举不全）；mock 页面数据仍以 contracts 事件为准，由
// contracts-align.test.ts 校验。

/** 尝试状态：started 进行中，success 成功，failed 失败。 */
export type AttemptStatus = 'started' | 'success' | 'failed';

/** 尝试明细行：GET /ledger/v1/attempts 的一行（attempts 表 28 列投影）。 */
export interface AttemptRow {
  attemptId: string;
  correlationId: string;
  /** New API 侧请求 ID；上游未回传时为 null。 */
  newApiRequestId: string | null;
  /** 同一 correlation 内的第 N 次尝试，从 1 起。 */
  attemptNo: number;
  callerId: string;
  model: string;
  channel: 'channel1' | 'channel2';
  identityId: string;
  scope: string;
  /** 承载该尝试的 pod；未记录时为 null。 */
  pod: string | null;
  /** pod 内槽位号；未落位时为 null。 */
  slot: number | null;
  internalSessionId: string;
  /** 本次尝试是否切换过坐席身份。 */
  switchedIdentity: boolean;
  status: AttemptStatus;
  /** 失败分类（如 429、403 的数字串）；成功或未分类时为 null。 */
  errorClass: string | null;
  /** 工具查询次数（通道一按次计量）；通道二或尚未发生时为 null。 */
  queryCount: number | null;
  promptTokens: string | null;
  candidatesTokens: string | null;
  thoughtsTokens: string | null;
  cachedTokens: string | null;
  totalTokens: string | null;
  /** New API 的额度类型原值；未回传时为 null。 */
  quotatype: string | null;
  /** 首包耗时（毫秒）；未结束时为 null。 */
  firstChunkMs: number | null;
  /** 总耗时（毫秒）；未结束时为 null。 */
  totalMs: number | null;
  receivedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  /** 官方额度窗口重置时刻；官方未给出时为 null。 */
  windowResetAt: string | null;
}

/** 尝试明细查询条件。查询参数在线格式里是 snake_case，由客户端转换。 */
export interface AttemptsQuery {
  page: number;
  pageSize: number;
  correlationId?: string;
  callerId?: string;
  channel?: 'channel1' | 'channel2';
  status?: AttemptStatus;
  from?: string;
  to?: string;
}

/** 模型用量聚合行：GET /ledger/v1/aggregate/models 的一行。 */
export interface ModelUsageRow {
  model: string;
  attemptsCount: number;
  successCount: number;
  queryCount: number;
  status429Count: number;
  status403Count: number;
  promptTokens: string;
  candidatesTokens: string;
  thoughtsTokens: string;
  cachedTokens: string;
  totalTokens: string;
}

export type ModelUsageQuery = {
  page: number;
  pageSize: number;
  channel?: 'channel1' | 'channel2';
  from?: string;
  to?: string;
};

/**
 * 坐席身份用量聚合行：GET /ledger/v1/aggregate/identities 的一行。
 * ledgerKind 直接用线格式字符串：daily/weekly 之外，日账分支还含保留维度
 * functional 的行，客户端不收窄枚举。
 */
export interface IdentityAggregateRow {
  identityId: string;
  ledgerKind: string;
  windowStart: string;
  model: string;
  attemptsCount: number;
  successCount: number;
  failedCount: number;
  queryCount: number;
  status429Count: number;
  status403Count: number;
  promptTokens: string;
  candidatesTokens: string;
  thoughtsTokens: string;
  cachedTokens: string;
  totalTokens: string;
  lastUsedAt: string | null;
}

export type IdentityUsageQuery = {
  identityId?: string;
  kinds?: ('daily' | 'weekly')[];
  since?: string;
  until?: string;
};

/** 对账报告类型：quota_diff 坐席额度差异，aggregate_check 聚合总量核对。 */
export type ReconciliationReportType = 'quota_diff' | 'aggregate_check';

/** 对账结论：flagged 差异超阈值，ok 一致，aggregate_only 待回填的候选行。 */
export type ReconciliationStatus = 'flagged' | 'ok' | 'aggregate_only';

/** 对账报告行：GET /ledger/v1/reconciliation 的一行。 */
export interface ReconciliationRow {
  reportId: string;
  reportType: ReconciliationReportType;
  identityId: string | null;
  ledgerKind: string | null;
  /** aggregate_check 候选行可无通道，为 null。 */
  channel: string | null;
  model: string | null;
  windowStart: string;
  windowEnd: string;
  platformValue: string | null;
  officialValue: string | null;
  diffValue: string | null;
  /** 差异判定阈值（percent），线格式随 numeric 列是字符串。 */
  thresholdPct: string;
  platformRequests: number | null;
  officialRequests: number | null;
  platformSuccesses: number | null;
  officialSuccesses: number | null;
  status: ReconciliationStatus;
  note: string | null;
  createdAt: string;
}

export type ReconciliationQuery = {
  reportType: ReconciliationReportType;
  channel?: 'channel1' | 'channel2';
  model?: string;
  page: number;
  pageSize: number;
};

/** 分页数据集响应：seat-ledger 的 { items, total, page, page_size } 转 camelCase。 */
export interface DatasetResult<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
}
