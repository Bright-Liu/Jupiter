/**
 * 各页面数据接口（design.md D3）。
 *
 * api/ 只定义类型与取数管道；mock 实现由各页面目录提供并注册（fixtures 在
 * pages/<页>/ 内自持，api/ 目录在骨架任务后冻结）。类型对齐 shared/contracts：
 * - 坐席身份状态用 IdentityState（七态枚举）与 IDENTITY_STATE_LABELS 展示名；
 * - 台账与请求监控的明细行走台账数据集类型（AttemptRow 等，见文件尾部）；
 * - 错误提示语义用错误码目录（error-codes）。
 */
import type { IdentityState } from '@jupiter/contracts';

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

// ---------- assistant-adapter live 形状（task 4.3） ----------

/**
 * GET /health/ready 的就绪状态（shared/admission health/routes.ts 的
 * ReadinessBody）。响应体只含状态枚举：status ok=200、unavailable=503，
 * dependencies 逐项 ok/unavailable。
 */
export interface AdapterHealth {
  status: 'ok' | 'unavailable';
  dependencies: {
    postgres: 'ok' | 'unavailable';
    redis: 'ok' | 'unavailable';
  };
}

/**
 * GET /v1/models 的一个模型条目（OpenAI 兼容 model 对象，边界处转 camelCase）。
 * adapter 对模型只提供这三个字段，通道归属、上游模型名、计费与用途说明
 * 没有数据源，live 视图一律显示「—」，不从 mock fixtures 抄值。
 */
export interface AdapterModel {
  /** 模型名，即对话请求里的 model 值。 */
  id: string;
  /** 进程加载时刻的 UNIX 秒（服务端常量）。 */
  created: number;
  /** 模型署名，assistant-adapter 恒为 jupiter。 */
  ownedBy: string;
}

// ---------- 台账数据集（add-console-ledger-live） ----------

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
  channel: 'channel1' | 'channel2' | 'channel3';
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
  channel?: 'channel1' | 'channel2' | 'channel3';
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
  channel?: 'channel1' | 'channel2' | 'channel3';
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
  channel?: 'channel1' | 'channel2' | 'channel3';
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

// ---------- 调度/容量数据集（complete-console-operations） ----------
//
// seat-router 管理面 scheduling/capacity 端点的响应投影（snake_case 在
// api/live-scheduling.ts / api/live-capacity.ts 边界处转 camelCase）。字段
// 白名单与路由 DTO 逐字段对齐（scheduling-routes.ts / capacity-routes.ts）；
// 时间字段保留原始 ISO，展示层经 api/time-format.ts 本地化。

/** 调度状态行：GET /admin/v1/scheduling/state 的一行（路由 schedulingStateDto 十字段）。 */
export interface SchedulingStateRow {
  identityId: string;
  channel: string;
  /** contracts 七态枚举；越界值在投影层按协议错误拒绝，不静默渲染。 */
  state: IdentityState;
  /** Redis 运行态的 pod；无租约时为 null。 */
  pod: string | null;
  inflight: number | null;
  maxConcurrency: number | null;
  allowedModels: string[] | null;
  cooldownUntil: string | null;
  quotaExhausted: boolean | null;
  lastErrorClass: string | null;
}

/** 调度状态查询条件。查询参数在线格式里是 snake_case，由客户端转换。 */
export interface SchedulingStateQuery {
  /** 1..200（服务端缺省 50）；控制台固定页长走显式值。 */
  limit: number;
  offset: number;
  identityId?: string;
  state?: IdentityState;
  channel?: string;
}

/** 调度事件行：GET /admin/v1/scheduling/events 的一行（路由 schedulingEventDto 十二字段）。 */
export interface SchedulingEventRow {
  /** bigserial 升序主键；等价时间序，熔断重建按它取各 scope 最后状态。 */
  eventId: number;
  ts: string;
  identityId: string | null;
  callerId: string | null;
  /** kind 是开放词汇表（随调度链路演进），不做封闭枚举；未知 kind 不丢行。 */
  kind: string;
  reason: string | null;
  correlationId: string | null;
  actor: string | null;
  sourceIp: string | null;
  beforeState: string | null;
  afterState: string | null;
  /** 自由 JSON（派单打分、处置说明等原样透出）。 */
  details: Record<string, unknown>;
}

/** 调度事件查询条件。kind 开放词汇，identityId 精确过滤。 */
export interface SchedulingEventsQuery {
  limit: number;
  offset: number;
  identityId?: string;
  kind?: string;
}

/**
 * 身份管理行：GET /admin/v1/identities 的一行（路由 identityDto 十六字段，
 * 含 Redis 合并的运行态）。端点无服务端分页（缺口见 tasks 1.6）。
 */
export interface IdentityAdminRow {
  identityId: string;
  channel: string;
  projectRef: string;
  credentialRef: string;
  allowedModels: string[];
  maxConcurrency: number;
  enabled: boolean;
  tosFrozen: boolean;
  cooldownUntil: string | null;
  quotaExhausted: boolean;
  notes: string | null;
  createdAt: string;
  updatedAt: string;
  state: IdentityState | null;
  pod: string | null;
  inflight: number | null;
}

/**
 * 调度策略记录：GET/PATCH /admin/v1/scheduling/policy 的 policy 对象。
 * policy_data 是自由 JSON record，已消费键仅 classification/dispatch；
 * 其余键只读展示，整对象 PATCH 不做深表单。
 */
export interface PolicyRecord {
  policyData: Record<string, unknown>;
  version: number;
  updatedBy: string;
  updatedAt: string;
}

/**
 * 容量快照：GET /admin/v1/capacity 的 snapshot 对象（路由 capacitySnapshotDto，
 * 字段一一对应 CapacitySnapshot）。data_quality 三注记原样透出，UI 必须以
 * 「桩数据/待校准」呈现，防止桩读数被误读为线上实测。
 */
export interface CapacitySummary {
  collectedAt: string;
  slotCapacity: { total: number; perPod: Record<string, number> };
  /** config 未初始化时为 null。 */
  activeTarget: number | null;
  actualActive: number;
  /** 七态全量（含 0）。 */
  stateCounts: Record<IdentityState, number>;
  dispatchableConcurrency: number;
  /** 桩源读数（dataQuality.queue 注记）。 */
  queueDepth: number;
  dispatchWaitP95Ms: number | null;
  slotUtilization: number | null;
  inflightTotal: number;
  reserve: number;
  /** 桩源读数（dataQuality.logins 注记）。 */
  loginsLastHour: number;
  loginFailureRate: number | null;
  stickyBindings: number;
  rebindsLastHour: number;
  dataQuality: { queue: string; logins: string; cache: string };
}

/**
 * 容量配置：GET /admin/v1/capacity 的 config 对象（capacityConfigDto 十五字段，
 * 全量透出）。config 未初始化时端点返回 null，控制卡显示空态不回退 mock 数字。
 */
export interface CapacityConfig {
  mode: 'off' | 'manual' | 'auto';
  activeTarget: number;
  maxTotalSlots: number;
  maxActiveIdentities: number;
  maxNewLoginsPerHour: number;
  maxIdentityTurnoverPercent: number;
  scaleUpStepMax: number;
  scaleDownStepMax: number;
  scaleUpCooldownMs: number;
  scaleDownCooldownMs: number;
  evaluationIntervalMs: number;
  /** 通道一日池三元组；null = 未设置（E8 校准前语义）。 */
  dailyPool: { demand: number; dailyCap: number; targetRatio: number } | null;
  version: number;
  updatedBy: string;
  updatedAt: string;
}

/** GET /admin/v1/capacity 的响应整体（快照 + 配置 + 数据质量注记在 snapshot 内）。 */
export interface CapacitySummaryResponse {
  snapshot: CapacitySummary;
  config: CapacityConfig | null;
  dataQuality: { queue: string; logins: string; cache: string };
}

/** 上限校验结果（recommendationItemDto 的 blocked_by 元素）。 */
export interface RecommendationLimitCheck {
  ok: boolean;
  /** ok=false 时携带：checkActiveTarget 的拒绝码。 */
  code?: string;
  reason?: string;
}

/**
 * 有序扩容建议条：GET /admin/v1/capacity/recommendations 的一行。action 是
 * 封闭四值；raise_active_target 带 suggested_step 与 blocked_by，hold 带
 * stop_conditions，其余两个动作只有 reason。
 */
export type RecommendationItem =
  | { action: 'use_existing_capacity'; reason: string }
  | { action: 'raise_active_target'; suggestedStep: number; reason: string; blockedBy: RecommendationLimitCheck[] }
  | { action: 'request_pod_scale'; reason: string }
  | { action: 'hold'; reason: string; stopConditions: string[] };

/** 建议响应整体：mode 与 config.mode 同源；off/未初始化时 items 为空。 */
export interface RecommendationsResponse {
  mode: 'off' | 'manual' | 'auto';
  items: RecommendationItem[];
  dataQuality: { queue: string; logins: string; cache: string };
}

/** 容量配置调整请求体：camelCase，至少一个配置字段；reason 必填（审计）。 */
export interface CapacityConfigPatch {
  reason: string;
  mode?: 'off' | 'manual';
  activeTarget?: number;
  maxTotalSlots?: number;
  maxActiveIdentities?: number;
  maxNewLoginsPerHour?: number;
  maxIdentityTurnoverPercent?: number;
  scaleUpStepMax?: number;
  scaleDownStepMax?: number;
  scaleUpCooldownMs?: number;
  scaleDownCooldownMs?: number;
  evaluationIntervalMs?: number;
}

/** 排空任务行：GET/POST /admin/v1/capacity/drain（路由 drainDto 九字段 + Pod 分支的 pending）。 */
export interface DrainTask {
  drainId: number;
  scope: 'identity' | 'pod';
  targetId: string;
  reason: string;
  requestedBy: string;
  requestedAt: string;
  deadlineAt: string | null;
  finishedAt: string | null;
  /** draining/completed/timeout（状态机无 cancelled——取消端点缺，见 tasks 1.6）。 */
  status: string;
  /** 仅 Pod 排空携带：尚被粘滞绑定钉住的身份清单。 */
  pending: { identityId: string; inflight: number; stickyCount: number }[] | null;
}

/** 排空提交请求体：identity/pod 二分支（scope 判别）。 */
export type DrainRequestBody =
  | { scope: 'identity'; identityId: string; reason: string }
  | { scope: 'pod'; podId: string; reason: string; timeoutMs: number };

/** 容量事件行：GET /admin/v1/capacity/events 的一行（与调度事件 DTO 同形状）。 */
export type CapacityEvent = SchedulingEventRow;

/** 容量事件查询条件。kind 封闭五类（capacity-events.ts），缺省全集。 */
export interface CapacityEventsQuery {
  limit: number;
  offset: number;
  kind?: (typeof CAPACITY_EVENT_KINDS)[number];
}

/** 容量事件 kind 封闭集（services/seat-router/src/capacity/capacity-events.ts）。 */
export const CAPACITY_EVENT_KINDS = [
  'capacity_config_updated',
  'pod_scale_requested',
  'drain_requested',
  'drain_finished',
  'drain_timeout',
] as const;

/** 熔断重建事件 kind：三个 kind 的事件按 event_id 取各 scope 最后状态。 */
export const BREAKER_EVENT_KINDS = ['pool_breaked', 'channel_frozen', 'channel_restored'] as const;

/**
 * 熔断当前态（由事件重建）：active 时携带 scope 与最后一条冻结事件；
 * scope 取事件 details.scope，缺省 channel:channel2（pool 熔断 scope=pool）。
 */
export type BreakerStatus =
  | { active: true; scope: string; kind: 'pool_breaked' | 'channel_frozen'; event: SchedulingEventRow }
  | { active: false };
