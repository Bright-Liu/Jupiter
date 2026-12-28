/**
 * GE 凭据生命周期审计事件 schema（跨服务契约）。
 *
 * 来源：add-ge-credential-refresh design.md D7（审计、吊销与离职生命周期）
 * 与 tasks 1.2。事件由 assistant-adapter 的 OAuth 刷新运行时在刷新成功/失败、
 * 进入 invalid_grant、refresh_token 轮换、轮换回写失败与本地吊销检测时
 * 以结构化日志发出；事件名（action 枚举）在契约登记，代码 MUST NOT 私造名称。
 *
 * 禁存字段：access_token、refresh_token、client_secret、id_token、邮箱明文。
 * schema 用 strict() 拒绝一切未知键，禁存键自然被拒；
 * FORBIDDEN_CREDENTIAL_EVENT_FIELDS 列出代表性禁存键，测试逐项验证拒绝。
 * 登记红线（ADR-007）：凭据登记只允许身份 ID、Secret/卷引用、状态与时间戳；
 * identity_id 是不透明标识，schema 层拒绝含 @ 的邮箱形态值。
 *
 * 状态枚举与指标 jupiter_ge_credential_state 的 state 标签同词表（src/metrics.ts）。
 */

import { z } from 'zod';

import { attemptIdSchema, correlationIdSchema } from './correlation.js';

/** ISO 8601 时间串，允许带时区偏移（与台账事件同口径）。 */
const isoDatetime = z.iso.datetime({ offset: true });

/**
 * 通道一令牌状态机七态（add-ge-credential-refresh design.md D2）：
 * - `unconfigured`：凭据目录或必需键缺失（含静态回退形态）
 * - `cold`：已加载凭据，尚无 access token
 * - `active`：access token 存在且剩余有效期高于提前量
 * - `refreshing`：刷新在途（进程内单飞）
 * - `refresh_failing`：最近一次刷新为可重试失败，退避中
 * - `invalid_grant`：token 端点判定凭据失效，慢探测
 * - `revoked_local`：凭据文件被删除/清空，已擦除内存令牌
 */
export const GE_CREDENTIAL_STATE_VALUES = [
  'unconfigured',
  'cold',
  'active',
  'refreshing',
  'refresh_failing',
  'invalid_grant',
  'revoked_local',
] as const;
export type GeCredentialState = (typeof GE_CREDENTIAL_STATE_VALUES)[number];

/** 令牌状态取值校验：未知状态不通过（枚举封闭）。 */
export const geCredentialStateSchema = z.enum(GE_CREDENTIAL_STATE_VALUES);

/**
 * 凭据生命周期事件 action 枚举（design.md D7 / tasks 1.2）。
 * 新事件名走 OpenSpec 变更评审，代码不得在契约外私造。
 */
export const GE_CREDENTIAL_ACTION_VALUES = [
  'refresh_succeeded',
  'refresh_failed',
  'invalid_grant',
  'token_rotated',
  'rotation_persist_failed',
  'credential_revoked_local',
] as const;
export type GeCredentialLifecycleAction = (typeof GE_CREDENTIAL_ACTION_VALUES)[number];

/** action 取值校验。 */
export const geCredentialActionSchema = z.enum(GE_CREDENTIAL_ACTION_VALUES);

/** 禁存字段代表键（design.md D7：令牌与邮箱一律不入事件；strict 下未知键全拒）。 */
export const FORBIDDEN_CREDENTIAL_EVENT_FIELDS = [
  'access_token',
  'refresh_token',
  'client_secret',
  'id_token',
  'email',
] as const;

/** Kubernetes 命名空间名形态（DNS-1123 label，≤63）。 */
const k8sNamespacePattern = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;

/** Kubernetes 对象名形态（DNS-1123 subdomain，≤253）。 */
const k8sNamePattern = /^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/;

/**
 * Secret/卷引用组：只登记位置，不含任何键值或凭据内容
 * （design.md D7「Secret/卷引用（namespace/name，不含键值）」）。
 */
const secretRefSchema = z
  .object({
    namespace: z.string().regex(k8sNamespacePattern),
    name: z.string().regex(k8sNamePattern),
  })
  .strict();

/**
 * 原因码形态：小写 snake_case 短码。取值含运行时原因（network_error、
 * secret_deleted 等）与 Google 标准错误码（invalid_grant、invalid_client），
 * 词表开放但形态封闭——自由文本一律拒绝，杜绝凭据片段经此字段漏出。
 */
const reasonCodeSchema = z.string().regex(/^[a-z0-9_]{1,64}$/);

/**
 * 不透明身份标识形态：字母数字开头，后续允许 `._:-`，≤128 字符。
 * 字符集结构性地排除 @ 与空白，邮箱形态值天然被拒
 * （邮箱只允许出现在集群外核对表）；用 pattern 而非 refine，
 * 保证 Zod 正本与生成的 JSON Schema（ajv 双消费）判定一致。
 */
const identityIdPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/** 凭据生命周期审计事件。字段集即 design.md D7 / tasks 1.2 的封闭清单。 */
export const credentialLifecycleEventSchema = z
  .object({
    action: geCredentialActionSchema,
    /** 不透明身份标识；邮箱形态值（含 @）被字符集拒绝。 */
    identity_id: z.string().regex(identityIdPattern),
    secret_ref: secretRefSchema,
    /** 事件发出时刻的令牌状态机状态。 */
    state: geCredentialStateSchema,
    /** 失败/轮换/吊销原因码；成功事件可缺省。 */
    reason_code: reasonCodeSchema.optional(),
    /** 触发本次刷新的请求关联（定时器驱动的主动刷新可缺省）。 */
    correlation_id: correlationIdSchema.optional(),
    /** 上游尝试关联（有则填，无则缺省）。 */
    attempt_id: attemptIdSchema.optional(),
    /** 事件发生时刻。 */
    occurred_at: isoDatetime,
  })
  .strict();
export type CredentialLifecycleEvent = z.infer<typeof credentialLifecycleEventSchema>;
