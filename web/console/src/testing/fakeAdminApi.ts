import { vi } from 'vitest';

/**
 * 测试用假管理 API（task 2.2）。
 *
 * 替换全局 fetch，按 shared/contracts/openapi/admin-api.yaml 的行为应答，
 * 单元与浏览器级测试都不发真实网络请求。行为逐条对齐
 * services/seat-router/src/admin/routes.ts 与 callers/validation.ts：
 * - 凭证只读 Authorization: Bearer；缺失或未知返回 401 admin_unauthorized；
 * - ops 凭证访问写操作或审计查询返回 403 admin_forbidden；
 * - 请求体字段必须是 camelCase，snake_case 或未知字段返回 400 invalid_caller_input；
 * - 请求体不是 JSON 对象返回 422 invalid_request_body；
 * - caller_id 重复返回 409 caller_conflict；未知接入方返回 404 caller_not_found；
 * - key 吊销只接受 active 状态，否则返回 404 key_not_found；
 * - 物理删除恒返回 409 caller_delete_not_allowed。
 */

export const ADMIN_TOKEN = 'test-admin-token';
export const OPS_TOKEN = 'test-ops-token';

export interface FakeCaller {
  caller_id: string;
  display_name: string;
  owner: string;
  status: 'enabled' | 'disabled';
  rpm_limit: number;
  max_concurrency: number;
  allowed_cidrs: string[];
  created_at: string;
  updated_at: string;
  model_patterns: string[];
}

export interface FakeKey {
  key_id: string;
  caller_id: string;
  key_prefix: string;
  status: 'active' | 'revoked';
  expires_at: string | null;
  last_used_at: string | null;
  created_at: string;
  revoked_at: string | null;
}

export interface FakeAuditEvent {
  audit_id: string;
  actor: string;
  actor_role: string;
  action: string;
  caller_id: string | null;
  key_id: string | null;
  correlation_id: string | null;
  source_ip: string | null;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  created_at: string;
}

// ---------- 调度/容量假数据（complete-console-operations task 1.5） ----------
//
// 线格式与 services/seat-router/src/admin/scheduling-routes.ts、capacity/capacity-routes.ts
// 的 DTO 逐字段对齐（snake_case 白名单）。行为对齐对应 zod schema 与服务语义：
// state/events 查询 strict（未知参数 400 invalid_scheduling_query）、limit 1..200；
// policy PATCH 请求体 { policyData: 对象 }（形状错误 422）、空对象 400
// invalid_policy_params、成功 version 自增；capacity config PATCH mode=auto 返回
// 400 invalid_capacity_params（E4/E7 reason）；drain 提交 202；容量事件五类 kind
// 由 config/drain/pod-scale 写路径追加；breaker restore 追加 channel_restored。

/** 身份行（identityDto 十六字段）。 */
export interface FakeIdentityRow {
  identity_id: string;
  channel: string;
  project_ref: string;
  credential_ref: string;
  allowed_models: string[];
  max_concurrency: number;
  enabled: boolean;
  tos_frozen: boolean;
  cooldown_until: string | null;
  quota_exhausted: boolean;
  notes: string | null;
  created_at: string;
  updated_at: string;
  state: string | null;
  pod: string | null;
  inflight: number | null;
}

/** 调度状态行（schedulingStateDto 十字段）。 */
export interface FakeSchedulingStateRow {
  identity_id: string;
  channel: string;
  state: string;
  pod: string | null;
  inflight: number | null;
  max_concurrency: number | null;
  allowed_models: string[] | null;
  cooldown_until: string | null;
  quota_exhausted: boolean | null;
  last_error_class: string | null;
}

/** 调度事件行（schedulingEventDto 十二字段，capacityEventDto 同形状）。 */
export interface FakeSchedulingEvent {
  event_id: number;
  ts: string;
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

/** 容量配置（capacityConfigDto 十五字段）。 */
export interface FakeCapacityConfig {
  mode: 'off' | 'manual' | 'auto';
  active_target: number;
  max_total_slots: number;
  max_active_identities: number;
  max_new_logins_per_hour: number;
  max_identity_turnover_percent: number;
  scale_up_step_max: number;
  scale_down_step_max: number;
  scale_up_cooldown_ms: number;
  scale_down_cooldown_ms: number;
  evaluation_interval_ms: number;
  daily_pool: Record<string, unknown> | null;
  version: number;
  updated_by: string;
  updated_at: string;
}

/** 排空任务（drainDto 九字段 + Pod 分支的 pending）。 */
export interface FakeDrain {
  drain_id: number;
  scope: 'identity' | 'pod';
  target_id: string;
  reason: string;
  requested_by: string;
  requested_at: string;
  deadline_at: string | null;
  finished_at: string | null;
  status: 'draining' | 'completed' | 'timeout';
  pending: { identity_id: string; inflight: number; sticky_count: number }[] | null;
}

/** 调度/容量假数据的种子（覆盖七态身份、熔断种子事件、容量配置）。 */
export interface FakeSchedulingSeed {
  identities: FakeIdentityRow[];
  stateRows: FakeSchedulingStateRow[];
  events: FakeSchedulingEvent[];
  config: FakeCapacityConfig;
  drains: FakeDrain[];
}

const SEVEN_STATES = ['reserve', 'cold', 'warm_idle', 'busy', 'rate_limited', 'cooldown', 'frozen'] as const;

/** 七态全覆盖的身份种子：储备 3、冷 1、暖空闲 2、忙 2、限速 1、冷却 2、冻结 1（TOS）。 */
function defaultSchedulingSeed(): FakeSchedulingSeed {
  const base = '2026-12-2';
  const identity = (
    id: string,
    channel: string,
    state: string,
    extra: Partial<FakeIdentityRow> = {},
  ): FakeIdentityRow => ({
    identity_id: id,
    channel,
    project_ref: 'projects/jupiter-seat',
    credential_ref: `kms://seats/${id}`,
    allowed_models: ['agy-gemini-5-flash'],
    max_concurrency: 2,
    enabled: true,
    tos_frozen: false,
    cooldown_until: null,
    quota_exhausted: false,
    notes: null,
    created_at: `${base}0T01:00:00.000Z`,
    updated_at: `${base}6T06:00:00.000Z`,
    state,
    pod: state === 'busy' || state === 'warm_idle' || state === 'rate_limited' ? 'seat-agent-7c9f' : state === 'cold' ? null : null,
    inflight: state === 'busy' ? 1 : 0,
    ...extra,
  });
  const identities: FakeIdentityRow[] = [
    identity('seat-0187', 'channel2', 'busy'),
    identity('seat-0203', 'channel2', 'busy', { inflight: 2 }),
    identity('seat-0211', 'channel2', 'warm_idle'),
    identity('seat-0219', 'channel1', 'warm_idle'),
    identity('seat-0240', 'channel1', 'cold', { pod: null }),
    identity('seat-0234', 'channel2', 'rate_limited'),
    identity('seat-0091', 'channel2', 'cooldown', { cooldown_until: '2026-12-29T09:14:00.000Z' }),
    identity('seat-0092', 'channel2', 'cooldown', { cooldown_until: '2026-12-29T09:14:00.000Z' }),
    identity('seat-0301', 'channel1', 'reserve'),
    identity('seat-0302', 'channel1', 'reserve'),
    identity('seat-0303', 'channel1', 'reserve'),
    identity('seat-0031', 'channel2', 'frozen', { tos_frozen: true, enabled: false, notes: 'TOS_VIOLATION（演练）' }),
  ];
  // 调度状态视图：占槽位四态 + cooldown + frozen；reserve 不在 state 端点内（无租约无运行态）。
  const stateRows: FakeSchedulingStateRow[] = identities
    .filter((row) => row.state !== 'reserve')
    .map((row) => ({
      identity_id: row.identity_id,
      channel: row.channel,
      state: row.state as string,
      pod: row.state === 'cold' ? null : row.pod,
      inflight: row.inflight,
      max_concurrency: row.max_concurrency,
      allowed_models: row.allowed_models,
      cooldown_until: row.cooldown_until,
      quota_exhausted: row.quota_exhausted,
      last_error_class: row.state === 'rate_limited' ? 'RATE_LIMIT_EXCEEDED' : null,
    }));
  // 事件种子：熔断三类（channel_frozen 最新 → 横幅出现）、派单理由、配额退出。
  const events: FakeSchedulingEvent[] = [
    {
      event_id: 1,
      ts: '2026-12-27T13:55:29.000Z',
      identity_id: 'seat-0203',
      caller_id: 'caller-alpha',
      kind: 'quota_exhausted',
      reason: '配额类 429：RESOURCE_EXHAUSTED',
      correlation_id: 'req_seed_ev1',
      actor: null,
      source_ip: null,
      before_state: 'busy',
      after_state: 'cooldown',
      details: { error_class: 'RESOURCE_EXHAUSTED' },
    },
    {
      event_id: 2,
      ts: '2026-12-27T14:02:11.000Z',
      identity_id: 'seat-0211',
      caller_id: 'caller-alpha',
      kind: 'dispatch_finished',
      reason: '会话 sess-8f3a 派单完成',
      correlation_id: 'req_seed_ev2',
      actor: null,
      source_ip: null,
      before_state: 'warm_idle',
      after_state: 'busy',
      details: {
        session: 'sess-8f3a2c',
        score: { alreadyActive: 50, headroom: 8, concurrency: -5 },
        rejected: [
          { identityId: 'seat-0187', reason: '预警 B 停派' },
          { identityId: 'seat-0203', reason: '用完 A' },
        ],
      },
    },
    {
      event_id: 3,
      ts: '2026-12-27T22:31:00.000Z',
      identity_id: 'seat-0031',
      caller_id: null,
      kind: 'channel_frozen',
      reason: 'tos_violation',
      correlation_id: 'req_seed_ev3',
      actor: 'fault-handler',
      source_ip: null,
      before_state: 'busy',
      after_state: 'frozen',
      details: { scope: 'channel:channel2', drill: true },
    },
  ];
  const config: FakeCapacityConfig = {
    mode: 'manual',
    active_target: 32,
    max_total_slots: 36,
    max_active_identities: 200,
    max_new_logins_per_hour: 60,
    max_identity_turnover_percent: 20,
    scale_up_step_max: 4,
    scale_down_step_max: 2,
    scale_up_cooldown_ms: 300_000,
    scale_down_cooldown_ms: 1_200_000,
    evaluation_interval_ms: 60_000,
    daily_pool: { demand: 2160, dailyCap: 120, targetRatio: 0.75 },
    version: 7,
    updated_by: 'admin:0a1b2c3d',
    updated_at: '2026-12-27T13:40:00.000Z',
  };
  const drains: FakeDrain[] = [];
  return { identities, stateRows, events, config, drains };
}

/** 被记录的一次请求：断言接线形态用。 */
export interface RecordedRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  /** 已 JSON.parse 的请求体；没有请求体时为 undefined。 */
  body: unknown;
  authorization: string | null;
  contentType: string | null;
}

interface HandleContext {
  method: string;
  path: string;
  query: URLSearchParams;
  requestId: string;
}

type Role = 'admin' | 'ops';

/** OpenAI 兼容错误对象（components/schemas/Error）。 */
export function errorBody(code: string, message: string, requestId: string): Record<string, unknown> {
  return {
    error: {
      message,
      type: code.startsWith('internal') || code === 'admission_store_unavailable' ? 'service_error' : 'invalid_request_error',
      code,
      request_id: requestId,
    },
  };
}

export function jsonResponse(status: number, body: unknown, requestId = 'req_fake'): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json',
      'x-request-id': requestId,
      'x-oneapi-request-id': requestId,
    },
  });
}

const CALLER_ID_PATTERN = /^[a-z][a-z0-9-]{2,63}$/;
const CREATE_FIELDS: ReadonlySet<string> = new Set([
  'callerId', 'displayName', 'owner', 'status', 'rpmLimit', 'maxConcurrency', 'allowedCidrs', 'modelPatterns',
]);
const UPDATE_FIELDS: ReadonlySet<string> = new Set([...CREATE_FIELDS].filter((k) => k !== 'callerId'));
const AUDIT_QUERY_FIELDS: ReadonlySet<string> = new Set(['caller_id', 'action', 'from', 'to', 'limit']);
const AUDIT_QUERY_LIMIT_MAX = 200;

class Rejection {
  constructor(readonly status: number, readonly code: string, readonly message: string) {}
}

function invalidInput(message: string): Rejection {
  return new Rejection(400, 'invalid_caller_input', message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) throw invalidInput(`${field} must be a non-empty string`);
  return value;
}

function positiveInt(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 2147483647) {
    throw invalidInput(`${field} must be a positive integer (1..2147483647)`);
  }
  return value;
}

function stringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) {
    throw invalidInput(`${field} must be an array of strings`);
  }
  return value as string[];
}

/** 创建载荷校验：结果字段转成线格式（snake_case），与真实服务落库形态一致。 */
function validateCreate(body: Record<string, unknown>): Omit<FakeCaller, 'created_at' | 'updated_at'> {
  for (const key of Object.keys(body)) {
    if (!CREATE_FIELDS.has(key)) throw invalidInput(`caller input rejected: field '${key}' is not accepted`);
  }
  const callerId = nonEmptyString(body.callerId, 'caller_id');
  if (!CALLER_ID_PATTERN.test(callerId)) throw invalidInput('caller_id must match ^[a-z][a-z0-9-]{2,63}$');
  const status = body.status === undefined ? 'enabled' : body.status;
  if (status !== 'enabled' && status !== 'disabled') throw invalidInput('status must be enabled or disabled');
  return {
    caller_id: callerId,
    display_name: nonEmptyString(body.displayName, 'display_name'),
    owner: nonEmptyString(body.owner, 'owner'),
    status,
    rpm_limit: positiveInt(body.rpmLimit, 'rpm_limit'),
    max_concurrency: positiveInt(body.maxConcurrency, 'max_concurrency'),
    allowed_cidrs: body.allowedCidrs === undefined ? [] : cidrList(body.allowedCidrs),
    model_patterns: body.modelPatterns === undefined ? [] : stringArray(body.modelPatterns, 'modelPatterns'),
  };
}

/** 部分更新载荷校验：至少一个字段，callerId 不可改。返回线格式字段。 */
function validateUpdate(body: Record<string, unknown>): Partial<FakeCaller> & { model_patterns?: string[] } {
  for (const key of Object.keys(body)) {
    if (!UPDATE_FIELDS.has(key)) {
      throw invalidInput(
        key === 'callerId' ? 'caller_id cannot be changed after creation' : `caller input rejected: field '${key}' is not accepted`,
      );
    }
  }
  const patch: Partial<FakeCaller> = {};
  if (body.displayName !== undefined) patch.display_name = nonEmptyString(body.displayName, 'display_name');
  if (body.owner !== undefined) patch.owner = nonEmptyString(body.owner, 'owner');
  if (body.status !== undefined) {
    if (body.status !== 'enabled' && body.status !== 'disabled') throw invalidInput('status must be enabled or disabled');
    patch.status = body.status as FakeCaller['status'];
  }
  if (body.rpmLimit !== undefined) patch.rpm_limit = positiveInt(body.rpmLimit, 'rpm_limit');
  if (body.maxConcurrency !== undefined) patch.max_concurrency = positiveInt(body.maxConcurrency, 'max_concurrency');
  if (body.allowedCidrs !== undefined) patch.allowed_cidrs = cidrList(body.allowedCidrs);
  if (body.modelPatterns !== undefined) (patch as { model_patterns?: string[] }).model_patterns = stringArray(body.modelPatterns, 'modelPatterns');
  if (Object.keys(patch).length === 0) throw invalidInput('update patch must contain at least one supported field');
  return patch;
}

const SECRET_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

/** IPv4 点分十进制或 CIDR 的严格形态；IPv6 只做粗略放行。与服务端一样拒绝 999.1.1.1 这类越界八位组。 */
function isCidrEntry(value: string): boolean {
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(\/\d{1,2})?$/.exec(value);
  if (v4) {
    return v4.slice(1, 5).every((octet) => Number(octet) <= 255) && (v4[5] === undefined || Number(v4[5].slice(1)) <= 32);
  }
  return /^[0-9A-Fa-f:]+(\/\d{1,3})?$/.test(value);
}

function cidrList(value: unknown): string[] {
  const list = stringArray(value, 'allowedCidrs');
  for (const entry of list) {
    if (!isCidrEntry(entry)) {
      throw invalidInput(`allowedCidrs entry must be a valid IP or CIDR, got ${JSON.stringify(entry)}`);
    }
  }
  return list;
}

/** 与 services/seat-router/src/callers/api-keys.ts 同形态：sk-seat-<uuid 去连字符>.<43 位随机串>。 */
function mintKeyMaterial(seq: number): { keyId: string; secret: string; prefix: string } {
  const keyId = `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`;
  const random = Array.from({ length: 43 }, () => SECRET_ALPHABET[Math.floor(Math.random() * SECRET_ALPHABET.length)]).join('');
  return {
    keyId,
    secret: `sk-seat-${keyId.replaceAll('-', '')}.${random}`,
    prefix: `sk-seat-${random.slice(0, 8)}`,
  };
}

function nowIso(): string {
  return new Date().toISOString();
}

function defaultSeed(): { callers: FakeCaller[]; keys: FakeKey[]; audit: FakeAuditEvent[] } {
  const callers: FakeCaller[] = [
    {
      caller_id: 'caller-alpha',
      display_name: '生产实例',
      owner: '平台组',
      status: 'enabled',
      rpm_limit: 600,
      max_concurrency: 40,
      allowed_cidrs: ['10.0.0.0/8'],
      created_at: '2026-12-18T02:00:00.000Z',
      updated_at: '2026-12-22T02:30:00.000Z',
      model_patterns: ['agy-gemini-*', 'ge-assistant-*'],
    },
    {
      caller_id: 'caller-beta',
      display_name: '研发测试',
      owner: '测试组',
      status: 'disabled',
      rpm_limit: 120,
      max_concurrency: 8,
      allowed_cidrs: [],
      created_at: '2026-12-19T01:00:00.000Z',
      updated_at: '2026-12-20T01:00:00.000Z',
      model_patterns: ['ge-assistant-*'],
    },
  ];
  const keys: FakeKey[] = [
    {
      key_id: '11111111-1111-4111-8111-111111111111',
      caller_id: 'caller-alpha',
      key_prefix: 'sk-seat-Alpha001',
      status: 'active',
      expires_at: null,
      last_used_at: '2026-12-23T01:02:03.000Z',
      created_at: '2026-12-18T02:00:00.000Z',
      revoked_at: null,
    },
    {
      key_id: '22222222-2222-4222-8222-222222222222',
      caller_id: 'caller-alpha',
      key_prefix: 'sk-seat-Alpha002',
      status: 'active',
      expires_at: null,
      last_used_at: null,
      created_at: '2026-12-22T02:30:00.000Z',
      revoked_at: null,
    },
    {
      key_id: '33333333-3333-4333-8333-333333333333',
      caller_id: 'caller-beta',
      key_prefix: 'sk-seat-Beta0001',
      status: 'revoked',
      expires_at: null,
      last_used_at: '2026-12-20T01:00:00.000Z',
      created_at: '2026-12-19T01:00:00.000Z',
      revoked_at: '2026-12-20T01:00:00.000Z',
    },
  ];
  const audit: FakeAuditEvent[] = [
    {
      audit_id: '1',
      actor: 'admin:0a1b2c3d',
      actor_role: 'admin',
      action: 'caller.create',
      caller_id: 'caller-alpha',
      key_id: null,
      correlation_id: 'req_seed_0001',
      source_ip: '10.0.0.9',
      before: null,
      after: { callerId: 'caller-alpha', displayName: '生产实例' },
      created_at: '2026-12-18T02:00:00.000Z',
    },
  ];
  return { callers, keys, audit };
}

/** 假管理 API 实例：安装后接管全局 fetch。 */
export interface FakeAdminApi {
  fetchMock: ReturnType<typeof vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>>;
  /** 按到达顺序记录的请求。 */
  requests: RecordedRequest[];
  callers: Map<string, FakeCaller>;
  keys: FakeKey[];
  audit: FakeAuditEvent[];
  /** 调度身份全量（task 1.5）：测试可改写后走 GET /admin/v1/identities 验证投影。 */
  identities: FakeIdentityRow[];
  /** 调度状态视图（占槽位 + cooldown/frozen 行）。 */
  stateRows: FakeSchedulingStateRow[];
  /** 调度事件（追加式；熔断 restore 追加 channel_restored）。 */
  events: FakeSchedulingEvent[];
  /** 容量事件（五类 kind；config/drain/pod-scale 写路径追加）。 */
  capacityEvents: FakeSchedulingEvent[];
  /** 容量配置（PATCH 后 version 自增）。 */
  capacityConfig: FakeCapacityConfig;
  /** 排空任务（提交追加；恒 draining，不做超时模拟）。 */
  drains: FakeDrain[];
  /** 故障注入：键为 `${method} ${path}`，值为应答工厂；删除前对该路由一直生效。 */
  failures: Map<string, () => Response>;
  /** 签发过的全部明文 key，供测试断言「明文只在一次性区域出现」。 */
  issuedSecrets: string[];
  /** token 到角色的映射。测试可改动它，模拟凭证中途失效或被降为只读。 */
  tokens: Map<string, Role>;
  /** 卸载：恢复全局 fetch 并清空记录。 */
  uninstall(): void;
}

/**
 * 安装假管理 API 并返回操作句柄。默认预置两个接入方（caller-alpha 启用、caller-beta 停用）。
 * 管理员凭证 ADMIN_TOKEN，只读凭证 OPS_TOKEN。
 */
export function installFakeAdminApi(): FakeAdminApi {
  const seed = defaultSeed();
  const callers = new Map(seed.callers.map((c) => [c.caller_id, c]));
  const keys: FakeKey[] = seed.keys.map((k) => ({ ...k }));
  const audit: FakeAuditEvent[] = seed.audit.map((a) => ({ ...a }));
  const requests: RecordedRequest[] = [];
  const failures = new Map<string, () => Response>();
  const issuedSecrets: string[] = [];
  const tokens = new Map<string, Role>([
    [ADMIN_TOKEN, 'admin'],
    [OPS_TOKEN, 'ops'],
  ]);
  // 调度/容量假数据状态（task 1.5）：种子可变，测试通过句柄改写。
  const schedulingSeed = defaultSchedulingSeed();
  const identities = schedulingSeed.identities;
  const stateRows = schedulingSeed.stateRows;
  const events = schedulingSeed.events;
  const capacityConfig: FakeCapacityConfig = { ...schedulingSeed.config };
  const drains = schedulingSeed.drains;
  const capacityEvents: FakeSchedulingEvent[] = [
    {
      event_id: 101,
      ts: '2026-12-27T13:40:00.000Z',
      identity_id: null,
      caller_id: null,
      kind: 'capacity_config_updated',
      reason: '人工：active 28 → 32',
      correlation_id: 'req_seed_cap1',
      actor: 'admin:0a1b2c3d',
      source_ip: '10.0.0.9',
      before_state: 'manual',
      after_state: 'manual',
      details: { before: { activeTarget: 28 }, after: { activeTarget: 32 }, version: 7 },
    },
  ];
  let eventSeq = 1000;
  let drainSeq = 0;
  let capacityEventSeq = 101;
  let policyVersion = 0;
  let seq = 100;
  let auditSeq = seed.audit.length;

  // 调度策略可变态：初始 null（服务端尚未写入策略），PATCH 后 version 自增。
  const fakePolicy: { value: Record<string, unknown> | null } = { value: null };

  /** 七态计数（容量快照 state_counts：全量含 0）。 */
  function stateCountMap(): Record<string, number> {
    const counts: Record<string, number> = {};
    for (const state of SEVEN_STATES) counts[state] = 0;
    for (const row of identities) {
      if (row.state !== null) counts[row.state] = (counts[row.state] ?? 0) + 1;
    }
    return counts;
  }

  /** 容量快照响应体（capacitySnapshotDto 白名单 + dataQuality 三注记）。 */
  function capacitySummaryBody(): Record<string, unknown> {
    const perPod: Record<string, number> = {
      'seat-agent-7c9f': 12,
      'seat-agent-7d2k': 12,
      'seat-agent-7m4x': 12,
    };
    const counts = stateCountMap();
    const actualActive = counts.busy + counts.warm_idle + counts.cold + counts.rate_limited;
    const occupying = identities.filter((row) => ['busy', 'warm_idle', 'cold', 'rate_limited'].includes(row.state ?? ''));
    const inflightTotal = occupying.reduce((sum, row) => sum + (row.inflight ?? 0), 0);
    const concurrencyCap = occupying.reduce((sum, row) => sum + row.max_concurrency, 0);
    const dispatchable = occupying.reduce((sum, row) => sum + Math.max(0, row.max_concurrency - (row.inflight ?? 0)), 0);
    return {
      snapshot: {
        collected_at: nowIso(),
        slot_capacity: { total: 36, per_pod: perPod },
        active_target: capacityConfig.active_target,
        actual_active: actualActive,
        state_counts: counts,
        dispatchable_concurrency: dispatchable,
        queue_depth: 0,
        dispatch_wait_p95_ms: null,
        slot_utilization: concurrencyCap === 0 ? null : Math.round((inflightTotal / concurrencyCap) * 1000) / 1000,
        inflight_total: inflightTotal,
        reserve: counts.reserve,
        logins_last_hour: 0,
        login_failure_rate: null,
        sticky_bindings: 5,
        rebinds_last_hour: 1,
        data_quality: {
          queue: 'dispatch_rejects_no_queue_subsystem',
          logins: 'login_pipeline_not_wired_stub',
          cache: 'baseline_not_established_e7_pending',
        },
      },
      config: { ...capacityConfig },
      data_quality: {
        queue: 'dispatch_rejects_no_queue_subsystem',
        logins: 'login_pipeline_not_wired_stub',
        cache: 'baseline_not_established_e7_pending',
      },
    };
  }

  /** 最新熔断事件 kind（三类里 event_id 最大者）；无事件返回 null。 */
  function latestBreakerKind(rows: FakeSchedulingEvent[]): string | null {
    let latest: FakeSchedulingEvent | null = null;
    for (const row of rows) {
      if (['pool_breaked', 'channel_frozen', 'channel_restored'].includes(row.kind)) {
        if (latest === null || row.event_id > latest.event_id) latest = row;
      }
    }
    return latest?.kind ?? null;
  }

  const summaryDto = (c: FakeCaller): Record<string, unknown> => ({
    caller_id: c.caller_id,
    display_name: c.display_name,
    owner: c.owner,
    status: c.status,
    rpm_limit: c.rpm_limit,
    max_concurrency: c.max_concurrency,
    allowed_cidrs: c.allowed_cidrs,
    created_at: c.created_at,
    updated_at: c.updated_at,
  });
  const detailDto = (c: FakeCaller): Record<string, unknown> => ({ ...summaryDto(c), model_patterns: c.model_patterns });
  const keyDto = (k: FakeKey): Record<string, unknown> => ({
    key_id: k.key_id,
    caller_id: k.caller_id,
    key_prefix: k.key_prefix,
    status: k.status,
    expires_at: k.expires_at,
    last_used_at: k.last_used_at,
    created_at: k.created_at,
    revoked_at: k.revoked_at,
  });

  const authenticate = (authorization: string | null): Role => {
    const presented = authorization !== null ? /^Bearer (\S+)$/.exec(authorization)?.[1] : undefined;
    const role = presented !== undefined ? tokens.get(presented) : undefined;
    if (role !== undefined) return role;
    throw new Rejection(401, 'admin_unauthorized', 'admin credentials required');
  };

  const requireCaller = (callerId: string): FakeCaller => {
    const caller = callers.get(callerId);
    if (!caller) throw new Rejection(404, 'caller_not_found', `caller '${callerId}' does not exist`);
    return caller;
  };

  const appendAudit = (role: Role, action: string, callerId: string | null, keyId: string | null, requestId: string, after: Record<string, unknown>, before: Record<string, unknown> | null = null): void => {
    auditSeq += 1;
    audit.unshift({
      audit_id: String(auditSeq),
      actor: `${role}:0a1b2c3d`,
      actor_role: role,
      action,
      caller_id: callerId,
      key_id: keyId,
      correlation_id: requestId,
      source_ip: '10.0.0.9',
      before,
      after,
      created_at: nowIso(),
    });
  };

  const handle = async (ctx: HandleContext, authorization: string | null, rawBody: string | null, contentType: string | null): Promise<Response> => {
    const { method, path, query, requestId } = ctx;
    const ok = (status: number, body: unknown) => jsonResponse(status, body, requestId);
    try {
      const failure = failures.get(`${method} ${path}`);
      if (failure) return failure();

      const role = authenticate(authorization);
      let body: unknown;
      if (rawBody !== null) {
        if (contentType === null || !contentType.startsWith('application/json')) {
          throw new Rejection(415, 'invalid_request', 'invalid request');
        }
        body = JSON.parse(rawBody);
      }
      const requireAdmin = (): void => {
        if (role !== 'admin') throw new Rejection(403, 'admin_forbidden', 'ops credentials are read-only; admin role required');
      };

      let m: RegExpExecArray | null;

      if (method === 'GET' && path === '/admin/v1/callers') {
        return ok(200, { callers: [...callers.values()].map(summaryDto) });
      }

      if (method === 'POST' && path === '/admin/v1/callers') {
        requireAdmin();
        if (!isRecord(body)) throw new Rejection(422, 'invalid_request_body', 'request body must be a JSON object with fields of valid JSON types');
        if (callers.has(String(body.callerId))) throw new Rejection(409, 'caller_conflict', `caller_id '${String(body.callerId)}' already exists`);
        const created: FakeCaller = { ...validateCreate(body), created_at: nowIso(), updated_at: nowIso() };
        callers.set(created.caller_id, created);
        appendAudit(role, 'caller.create', created.caller_id, null, requestId, { callerId: created.caller_id, displayName: created.display_name });
        return ok(201, detailDto(created));
      }

      if ((m = /^\/admin\/v1\/callers\/([^/]+)$/.exec(path))) {
        const callerId = decodeURIComponent(m[1] ?? '');
        if (method === 'GET') {
          return ok(200, detailDto(requireCaller(callerId)));
        }
        if (method === 'PATCH') {
          requireAdmin();
          if (!isRecord(body)) throw new Rejection(422, 'invalid_request_body', 'request body must be a JSON object with fields of valid JSON types');
          const caller = requireCaller(callerId);
          const patch = validateUpdate(body);
          const before: Record<string, unknown> = summaryDto(caller);
          Object.assign(caller, patch);
          caller.updated_at = nowIso();
          appendAudit(role, 'caller.update', callerId, null, requestId, summaryDto(caller), before);
          return ok(200, detailDto(caller));
        }
        if (method === 'DELETE') {
          requireAdmin();
          throw new Rejection(409, 'caller_delete_not_allowed', 'physical delete is not allowed; deactivate the caller instead (停用: PATCH status="disabled")');
        }
      }

      if ((m = /^\/admin\/v1\/callers\/([^/]+)\/keys$/.exec(path))) {
        const callerId = decodeURIComponent(m[1] ?? '');
        // 存在性校验：未知接入方返回 404 caller_not_found
        requireCaller(callerId);
        if (method === 'GET') {
          return ok(200, { keys: keys.filter((k) => k.caller_id === callerId).map(keyDto) });
        }
        if (method === 'POST') {
          requireAdmin();
          if (!isRecord(body)) throw new Rejection(422, 'invalid_request_body', 'request body must be a JSON object with fields of valid JSON types');
          for (const key of Object.keys(body)) {
            if (key !== 'expiresAt') throw new Rejection(422, 'invalid_request_body', `request body rejected: field '${key}' is not accepted`);
          }
          if (body.expiresAt !== undefined) {
            const expiry = typeof body.expiresAt === 'string' ? new Date(body.expiresAt) : new Date(NaN);
            if (Number.isNaN(expiry.getTime()) || expiry.getTime() <= Date.now()) {
              throw new Rejection(400, 'invalid_key_input', 'expiresAt must be in the future');
            }
          }
          const material = mintKeyMaterial(++seq);
          issuedSecrets.push(material.secret);
          const created: FakeKey = {
            key_id: material.keyId,
            caller_id: callerId,
            key_prefix: material.prefix,
            status: 'active',
            expires_at: body.expiresAt !== undefined ? new Date(body.expiresAt as string).toISOString() : null,
            last_used_at: null,
            created_at: nowIso(),
            revoked_at: null,
          };
          keys.push(created);
          appendAudit(role, 'key.create', callerId, created.key_id, requestId, { keyId: created.key_id, keyPrefix: created.key_prefix });
          return ok(201, { ...keyDto(created), secret: material.secret });
        }
      }

      if ((m = /^\/admin\/v1\/callers\/([^/]+)\/keys\/([^/]+)\/revoke$/.exec(path)) && method === 'POST') {
        requireAdmin();
        const callerId = decodeURIComponent(m[1] ?? '');
        requireCaller(callerId);
        const keyId = decodeURIComponent(m[2] ?? '');
        const key = keys.find((k) => k.key_id === keyId && k.caller_id === callerId && k.status === 'active');
        if (!key) throw new Rejection(404, 'key_not_found', `no active key '${keyId}' for caller '${callerId}'`);
        key.status = 'revoked';
        key.revoked_at = nowIso();
        appendAudit(role, 'key.revoke', callerId, keyId, requestId, keyDto(key), { ...keyDto(key), status: 'active', revoked_at: null });
        return ok(200, keyDto(key));
      }

      if (method === 'GET' && path === '/admin/v1/audit') {
        requireAdmin();
        for (const name of query.keys()) {
          if (!AUDIT_QUERY_FIELDS.has(name)) throw new Rejection(400, 'invalid_audit_query', 'invalid audit query parameters');
        }
        const limitText = query.get('limit');
        const limit = limitText === null ? 50 : Number(limitText);
        if (!Number.isInteger(limit) || limit < 1 || limit > AUDIT_QUERY_LIMIT_MAX) {
          throw new Rejection(400, 'invalid_audit_query', 'invalid audit query parameters');
        }
        return ok(200, { events: audit.slice(0, limit) });
      }

      // ---- 调度/容量假端点（task 1.5）：行为对齐 scheduling-schemas / capacity-schemas ----

      const parsePageQuery = (allowed: ReadonlySet<string>): { limit: number; offset: number } => {
        for (const name of query.keys()) {
          if (!allowed.has(name)) throw new Rejection(400, 'invalid_scheduling_query', 'invalid scheduling query parameters');
        }
        const limitText = query.get('limit');
        const limit = limitText === null ? 50 : Number(limitText);
        const offsetText = query.get('offset');
        const offset = offsetText === null ? 0 : Number(offsetText);
        if (!Number.isInteger(limit) || limit < 1 || limit > 200 || !Number.isInteger(offset) || offset < 0) {
          throw new Rejection(400, 'invalid_scheduling_query', 'invalid scheduling query parameters');
        }
        return { limit, offset };
      };

      if (method === 'GET' && path === '/admin/v1/identities') {
        return ok(200, { identities: identities.map((row) => ({ ...row, allowed_models: [...row.allowed_models] })) });
      }

      if (method === 'GET' && path === '/admin/v1/scheduling/state') {
        const { limit, offset } = parsePageQuery(new Set(['identity_id', 'state', 'channel', 'limit', 'offset']));
        const stateParam = query.get('state');
        if (stateParam !== null && !(SEVEN_STATES as readonly string[]).includes(stateParam)) {
          throw new Rejection(400, 'invalid_scheduling_query', 'invalid scheduling query parameters');
        }
        const identityId = query.get('identity_id');
        const channel = query.get('channel');
        const filtered = stateRows.filter((row) => {
          if (identityId !== null && row.identity_id !== identityId) return false;
          if (stateParam !== null && row.state !== stateParam) return false;
          if (channel !== null && row.channel !== channel) return false;
          return true;
        });
        const sorted = [...filtered].sort((a, b) => (a.identity_id < b.identity_id ? -1 : a.identity_id > b.identity_id ? 1 : 0));
        return ok(200, {
          identities: sorted.slice(offset, offset + limit).map((row) => ({ ...row })),
          total: filtered.length,
        });
      }

      if (method === 'GET' && path === '/admin/v1/scheduling/events') {
        const { limit, offset } = parsePageQuery(new Set(['identity_id', 'kind', 'limit', 'offset']));
        const identityId = query.get('identity_id');
        const kind = query.get('kind');
        const filtered = events.filter((row) => {
          if (identityId !== null && row.identity_id !== identityId) return false;
          if (kind !== null && row.kind !== kind) return false;
          return true;
        });
        const sorted = [...filtered].sort((a, b) => a.event_id - b.event_id);
        return ok(200, {
          events: sorted.slice(offset, offset + limit).map((row) => ({ ...row, details: { ...row.details } })),
          total: filtered.length,
        });
      }

      if (method === 'GET' && path === '/admin/v1/scheduling/policy') {
        return ok(200, { policy: fakePolicy.value });
      }

      if (method === 'PATCH' && path === '/admin/v1/scheduling/policy') {
        requireAdmin();
        if (!isRecord(body)) throw new Rejection(422, 'invalid_request_body', 'request body must be a JSON object with fields of valid JSON types');
        for (const key of Object.keys(body)) {
          if (key !== 'policyData') throw new Rejection(422, 'invalid_request_body', `request body rejected: field '${key}' is not accepted`);
        }
        const policyData = body.policyData;
        if (!isRecord(policyData)) throw new Rejection(422, 'invalid_request_body', 'request body must be a JSON object with fields of valid JSON types');
        if (Object.keys(policyData).length === 0) {
          throw new Rejection(400, 'invalid_policy_params', 'policy_data must be a non-empty JSON object');
        }
        policyVersion += 1;
        fakePolicy.value = {
          policy_data: policyData,
          version: policyVersion,
          updated_by: `${role}:0a1b2c3d`,
          updated_at: nowIso(),
        };
        return ok(200, { policy: fakePolicy.value });
      }

      if ((m = /^\/admin\/v1\/scheduling\/breakers\/([^/]+)\/restore$/.exec(path)) && method === 'POST') {
        requireAdmin();
        const scope = decodeURIComponent(m[1] ?? '');
        if (scope !== 'pool' && scope !== 'channel:channel2') {
          throw new Rejection(400, 'invalid_breaker_scope', `unknown breaker scope '${scope}'; restorable scopes are pool, channel:channel2`);
        }
        eventSeq += 1;
        events.push({
          event_id: eventSeq,
          ts: nowIso(),
          identity_id: null,
          caller_id: null,
          kind: 'channel_restored',
          reason: '人工确认恢复',
          correlation_id: requestId,
          actor: `${role}:0a1b2c3d`,
          source_ip: '10.0.0.9',
          before_state: 'active',
          after_state: 'inactive',
          details: { scope },
        });
        return ok(200, { scope, restored: true });
      }

      if (method === 'GET' && path === '/admin/v1/capacity') {
        return ok(200, capacitySummaryBody());
      }

      if (method === 'GET' && path === '/admin/v1/capacity/recommendations') {
        const summary = capacitySummaryBody();
        const breakerActive = latestBreakerKind(events) !== 'channel_restored' && latestBreakerKind(events) !== null;
        const items: Record<string, unknown>[] = [];
        if (capacityConfig.mode !== 'off') {
          if (breakerActive) {
            items.push({
              action: 'hold',
              reason: '熔断生效（pool/channel2 breaker active），停止扩容并告警；命中条件：breaker_active',
              stop_conditions: ['breaker_active'],
            });
          } else {
            const step = capacityConfig.scale_up_step_max;
            const withinLimit = capacityConfig.active_target + step <= capacityConfig.max_active_identities;
            items.push({
              action: 'raise_active_target',
              suggested_step: step,
              reason: `排队会话存在且可派并发余量不足：建议激活目标 +${step}`,
              blocked_by: withinLimit
                ? [{ ok: true }]
                : [{ ok: false, code: 'exceeds_max_active_identities', reason: `max_active_identities=${capacityConfig.max_active_identities}` }],
            });
          }
        }
        return ok(200, { mode: capacityConfig.mode, items, data_quality: summary.data_quality });
      }

      if (method === 'PATCH' && path === '/admin/v1/capacity/config') {
        requireAdmin();
        if (!isRecord(body)) throw new Rejection(422, 'invalid_request_body', 'request body must be a JSON object with fields of valid JSON types');
        const CONFIG_FIELDS = new Set([
          'reason', 'mode', 'activeTarget', 'maxTotalSlots', 'maxActiveIdentities', 'maxNewLoginsPerHour',
          'maxIdentityTurnoverPercent', 'scaleUpStepMax', 'scaleDownStepMax', 'scaleUpCooldownMs',
          'scaleDownCooldownMs', 'evaluationIntervalMs', 'dailyPool',
        ]);
        for (const key of Object.keys(body)) {
          if (!CONFIG_FIELDS.has(key)) throw new Rejection(422, 'invalid_request_body', `request body rejected: field '${key}' is not accepted`);
        }
        const reason = body.reason;
        if (typeof reason !== 'string' || reason.length < 1 || reason.length > 512) {
          throw new Rejection(422, 'invalid_request_body', 'request body must be a JSON object with fields of valid JSON types');
        }
        const patchKeys = [...Object.keys(body)].filter((k) => k !== 'reason');
        if (patchKeys.length === 0) {
          throw new Rejection(400, 'invalid_capacity_params', 'capacity config update requires at least one configuration field');
        }
        if (body.mode !== undefined) {
          if (body.mode === 'auto') {
            throw new Rejection(
              400,
              'invalid_capacity_params',
              "mode 'auto' is not available: E4/E7 calibration pending (scale windows and cache baseline not established)",
            );
          }
          if (body.mode !== 'off' && body.mode !== 'manual') {
            throw new Rejection(400, 'invalid_capacity_params', "mode must be 'off' or 'manual'");
          }
        }
        for (const key of ['activeTarget', 'maxTotalSlots', 'maxActiveIdentities', 'maxNewLoginsPerHour', 'scaleUpStepMax', 'scaleDownStepMax', 'scaleUpCooldownMs', 'scaleDownCooldownMs']) {
          const value = body[key];
          if (value !== undefined && (!Number.isInteger(value) || (value as number) < 0)) {
            throw new Rejection(400, 'invalid_capacity_params', `${key} must be a non-negative integer`);
          }
        }
        const before = { ...capacityConfig };
        if (body.activeTarget !== undefined) {
          const limit = (body.maxActiveIdentities as number | undefined) ?? capacityConfig.max_active_identities;
          if ((body.activeTarget as number) > limit) {
            throw new Rejection(400, 'invalid_capacity_params', `active_target exceeds max_active_identities (${limit})`);
          }
        }
        if (body.mode !== undefined) capacityConfig.mode = body.mode as FakeCapacityConfig['mode'];
        if (body.activeTarget !== undefined) capacityConfig.active_target = body.activeTarget as number;
        if (body.maxTotalSlots !== undefined) capacityConfig.max_total_slots = body.maxTotalSlots as number;
        if (body.maxActiveIdentities !== undefined) capacityConfig.max_active_identities = body.maxActiveIdentities as number;
        if (body.maxNewLoginsPerHour !== undefined) capacityConfig.max_new_logins_per_hour = body.maxNewLoginsPerHour as number;
        if (body.maxIdentityTurnoverPercent !== undefined) capacityConfig.max_identity_turnover_percent = body.maxIdentityTurnoverPercent as number;
        if (body.scaleUpStepMax !== undefined) capacityConfig.scale_up_step_max = body.scaleUpStepMax as number;
        if (body.scaleDownStepMax !== undefined) capacityConfig.scale_down_step_max = body.scaleDownStepMax as number;
        if (body.scaleUpCooldownMs !== undefined) capacityConfig.scale_up_cooldown_ms = body.scaleUpCooldownMs as number;
        if (body.scaleDownCooldownMs !== undefined) capacityConfig.scale_down_cooldown_ms = body.scaleDownCooldownMs as number;
        if (body.evaluationIntervalMs !== undefined) capacityConfig.evaluation_interval_ms = body.evaluationIntervalMs as number;
        capacityConfig.version += 1;
        capacityConfig.updated_by = `${role}:0a1b2c3d`;
        capacityConfig.updated_at = nowIso();
        capacityEventSeq += 1;
        capacityEvents.push({
          event_id: capacityEventSeq,
          ts: nowIso(),
          identity_id: null,
          caller_id: null,
          kind: 'capacity_config_updated',
          reason,
          correlation_id: requestId,
          actor: `${role}:0a1b2c3d`,
          source_ip: '10.0.0.9',
          before_state: before.mode,
          after_state: capacityConfig.mode,
          details: { before: { activeTarget: before.active_target }, after: { activeTarget: capacityConfig.active_target }, version: capacityConfig.version },
        });
        return ok(200, { config: { ...capacityConfig } });
      }

      if (method === 'GET' && path === '/admin/v1/capacity/drain') {
        return ok(200, { drains: drains.map((row) => ({ ...row, pending: row.pending === null ? null : row.pending.map((p) => ({ ...p })) })) });
      }

      if (method === 'POST' && path === '/admin/v1/capacity/drain') {
        requireAdmin();
        if (!isRecord(body)) throw new Rejection(422, 'invalid_request_body', 'request body must be a JSON object with fields of valid JSON types');
        const reason = body.reason;
        if (typeof reason !== 'string' || reason.length < 1 || reason.length > 512) {
          throw new Rejection(422, 'invalid_request_body', 'request body must be a JSON object with fields of valid JSON types');
        }
        drainSeq += 1;
        const record: FakeDrain = {
          drain_id: drainSeq,
          scope: body.scope === 'pod' ? 'pod' : 'identity',
          target_id: String(body.scope === 'pod' ? body.podId : body.identityId ?? ''),
          reason,
          requested_by: `${role}:0a1b2c3d`,
          requested_at: nowIso(),
          deadline_at: body.scope === 'pod' ? new Date(Date.now() + Number(body.timeoutMs ?? 60000)).toISOString() : null,
          finished_at: null,
          status: 'draining',
          pending:
            body.scope === 'pod'
              ? [{ identity_id: 'seat-0162', inflight: 1, sticky_count: 3 }]
              : null,
        };
        if (record.target_id.length === 0) {
          throw new Rejection(400, 'invalid_capacity_params', 'drain target is required');
        }
        drains.push(record);
        capacityEventSeq += 1;
        capacityEvents.push({
          event_id: capacityEventSeq,
          ts: record.requested_at,
          identity_id: record.scope === 'identity' ? record.target_id : null,
          caller_id: null,
          kind: 'drain_requested',
          reason,
          correlation_id: requestId,
          actor: record.requested_by,
          source_ip: '10.0.0.9',
          before_state: null,
          after_state: 'draining',
          details: { scope: record.scope, target: record.target_id },
        });
        return ok(202, { drain: { ...record } });
      }

      if (method === 'GET' && path === '/admin/v1/capacity/events') {
        const { limit, offset } = parsePageQuery(new Set(['kind', 'limit', 'offset']));
        const kind = query.get('kind');
        const kinds = kind === null ? ['capacity_config_updated', 'pod_scale_requested', 'drain_requested', 'drain_finished', 'drain_timeout'] : [kind];
        const filtered = capacityEvents.filter((row) => kinds.includes(row.kind));
        const sorted = [...filtered].sort((a, b) => b.event_id - a.event_id);
        return ok(200, {
          events: sorted.slice(offset, offset + limit).map((row) => ({ ...row, details: { ...row.details } })),
          total: filtered.length,
        });
      }

      if (method === 'POST' && path === '/admin/v1/capacity/pod-scale-events') {
        requireAdmin();
        if (!isRecord(body)) throw new Rejection(422, 'invalid_request_body', 'request body must be a JSON object with fields of valid JSON types');
        for (const key of Object.keys(body)) {
          if (key !== 'reason') throw new Rejection(422, 'invalid_request_body', `request body rejected: field '${key}' is not accepted`);
        }
        const reason = body.reason;
        if (typeof reason !== 'string' || reason.length < 1 || reason.length > 512) {
          throw new Rejection(422, 'invalid_request_body', 'request body must be a JSON object with fields of valid JSON types');
        }
        capacityEventSeq += 1;
        const event: FakeSchedulingEvent = {
          event_id: capacityEventSeq,
          ts: nowIso(),
          identity_id: null,
          caller_id: null,
          kind: 'pod_scale_requested',
          reason,
          correlation_id: requestId,
          actor: `${role}:0a1b2c3d`,
          source_ip: '10.0.0.9',
          before_state: null,
          after_state: null,
          details: { note: 'advisory-only; seat-router does not scale pods (SRE handles the request)' },
        };
        capacityEvents.push(event);
        return ok(201, { event: { ...event, details: { ...event.details } } });
      }

      throw new Rejection(404, 'invalid_request', 'route not found');
    } catch (error) {
      if (error instanceof Rejection) {
        return jsonResponse(error.status, errorBody(error.code, error.message, requestId), requestId);
      }
      throw error;
    }
  };

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw, 'http://localhost:3000/');
    const headers = new Headers(init?.headers);
    const rawBody = typeof init?.body === 'string' ? init.body : null;
    const authorization = headers.get('authorization');
    requests.push({
      method: (init?.method ?? 'GET').toUpperCase(),
      path: url.pathname,
      query: url.searchParams,
      body: rawBody !== null ? JSON.parse(rawBody) : undefined,
      authorization,
      contentType: headers.get('content-type'),
    });
    seq += 1;
    return handle(
      { method: (init?.method ?? 'GET').toUpperCase(), path: url.pathname, query: url.searchParams, requestId: `req_fake_${seq}` },
      authorization,
      rawBody,
      headers.get('content-type'),
    );
  });

  vi.stubGlobal('fetch', fetchMock);
  return {
    fetchMock,
    requests,
    callers,
    keys,
    audit,
    identities,
    stateRows,
    events,
    capacityEvents,
    capacityConfig,
    drains,
    failures,
    issuedSecrets,
    tokens,
    uninstall(): void {
      vi.unstubAllGlobals();
    },
  };
}

/** 取某条路由的请求记录。 */
export function requestsTo(api: FakeAdminApi, method: string, path: string): RecordedRequest[] {
  return api.requests.filter((r) => r.method === method && r.path === path);
}
