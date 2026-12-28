/**
 * 会话缓存键格式契约（跨服务契约）。
 *
 * 来源（design.md D3）：生产设计篇 §6.2「池身份状态机」的 seat-router 状态外置清单。
 * 只冻结键的**格式**（段结构、分隔符、字段编码）；Redis 键前缀等部署配置不进本包（D5），
 * 部署层如需环境前缀，在本模块产出的键外再整体拼接。
 *
 * 键清单（对齐 §6.2 外置清单）：
 * - 会话粘滞绑定：`sticky:{caller_id}:{session_digest}`，值为身份与 ACP 会话号，带过期时间；
 * - 身份当前状态与所在 Pod：`identity:{identity_id}:state`；
 * - 并发占用计数：`identity:{identity_id}:inflight`；
 * - 429 计数与限速冷却截止：`identity:{identity_id}:rate429`；
 * - 派发副本存活心跳：`pod:{pod_id}:heartbeat`，值为 Pod 标识，带 TTL
 *   （harden-dispatch-state-machine design.md D2；健康 Pod 集合由 SCAN 存活心跳键得到）。
 *
 * 字段编码规则：
 * - `caller_id`、`identity_id`：1-64 字符，仅字母数字与 `._-`，禁止分隔符 `:`；
 * - `session_digest`：会话标识的 SHA-256 摘要前 32 个十六进制字符（computeSessionDigest 产出）。
 *   §6.2：粘滞键优先取会话标识，没有则取系统提示词加首条用户消息的摘要，并加租户维度；
 *   多租户隔离由 caller_id 段承担（caller-access spec「多实例隔离」场景）。
 */

import { createHash } from 'node:crypto';

import { z } from 'zod';

/** 键内安全组件：不含 `:`，不会破坏键段结构。 */
export const KEY_COMPONENT_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

/** 会话摘要段：32 个小写十六进制字符。 */
export const SESSION_DIGEST_PATTERN = /^[0-9a-f]{32}$/;

export const callerKeyComponentSchema = z.string().regex(KEY_COMPONENT_PATTERN);
export const identityKeyComponentSchema = z.string().regex(KEY_COMPONENT_PATTERN);
export const podKeyComponentSchema = z.string().regex(KEY_COMPONENT_PATTERN);
export const sessionDigestSchema = z.string().regex(SESSION_DIGEST_PATTERN);

/** 键段分隔符。 */
export const KEY_SEPARATOR = ':';

/** 会话粘滞键段前缀。 */
export const STICKY_KEY_SEGMENT = 'sticky';

/** 身份状态键段前缀。 */
export const IDENTITY_KEY_SEGMENT = 'identity';

/** 副本心跳键段前缀（harden-dispatch-state-machine design.md D2）。 */
export const POD_KEY_SEGMENT = 'pod';

/** 心跳键第三段固定用途名。 */
export const POD_HEARTBEAT_SEGMENT = 'heartbeat';

/** 计算会话摘要：对输入 parts 依序做 SHA-256，取十六进制前 32 字符。
 *  摘要输入建议为 [会话标识] 或 [系统提示词, 首条用户消息]（§6.2），由调度侧决定并保持稳定。 */
export function computeSessionDigest(parts: readonly string[]): string {
  return createHash('sha256').update(parts.join('\u0000')).digest('hex').slice(0, 32);
}

/** 构造会话粘滞键；非法组件抛 ZodError。 */
export function buildStickyKey(callerId: string, sessionDigest: string): string {
  return [
    STICKY_KEY_SEGMENT,
    callerKeyComponentSchema.parse(callerId),
    sessionDigestSchema.parse(sessionDigest),
  ].join(KEY_SEPARATOR);
}

/** 解析会话粘滞键；结构或组件非法返回 undefined。 */
export function parseStickyKey(key: string): { callerId: string; sessionDigest: string } | undefined {
  const segments = key.split(KEY_SEPARATOR);
  if (segments.length !== 3 || segments[0] !== STICKY_KEY_SEGMENT) {
    return undefined;
  }
  const callerId = segments[1];
  const sessionDigest = segments[2];
  const caller = callerKeyComponentSchema.safeParse(callerId);
  const digest = sessionDigestSchema.safeParse(sessionDigest);
  if (!caller.success || !digest.success || caller.data === undefined || digest.data === undefined) {
    return undefined;
  }
  return { callerId: caller.data, sessionDigest: digest.data };
}

/** 构造身份状态键；非法组件抛 ZodError。 */
export function buildIdentityStateKey(identityId: string): string {
  return [IDENTITY_KEY_SEGMENT, identityKeyComponentSchema.parse(identityId), 'state'].join(KEY_SEPARATOR);
}

/** 构造身份并发计数键。 */
export function buildIdentityInflightKey(identityId: string): string {
  return [IDENTITY_KEY_SEGMENT, identityKeyComponentSchema.parse(identityId), 'inflight'].join(KEY_SEPARATOR);
}

/** 构造身份 429 计数与冷却截止键。 */
export function buildIdentityRateLimitKey(identityId: string): string {
  return [IDENTITY_KEY_SEGMENT, identityKeyComponentSchema.parse(identityId), 'rate429'].join(KEY_SEPARATOR);
}

/** 解析 `identity:` 前缀三类键，返回身份标识与键用途；结构非法返回 undefined。 */
export function parseIdentityKey(
  key: string,
): { identityId: string; kind: 'state' | 'inflight' | 'rate429' } | undefined {
  const segments = key.split(KEY_SEPARATOR);
  if (segments.length !== 3 || segments[0] !== IDENTITY_KEY_SEGMENT) {
    return undefined;
  }
  const identityId = segments[1];
  const kind = segments[2];
  const identity = identityKeyComponentSchema.safeParse(identityId);
  if (!identity.success || identity.data === undefined) {
    return undefined;
  }
  if (kind !== 'state' && kind !== 'inflight' && kind !== 'rate429') {
    return undefined;
  }
  return { identityId: identity.data, kind };
}

/** 构造派发副本心跳键；非法 Pod 标识抛 ZodError。 */
export function buildPodHeartbeatKey(podId: string): string {
  return [POD_KEY_SEGMENT, podKeyComponentSchema.parse(podId), POD_HEARTBEAT_SEGMENT].join(KEY_SEPARATOR);
}

/** 解析派发副本心跳键，返回 Pod 标识；结构或组件非法返回 undefined。 */
export function parsePodHeartbeatKey(key: string): { podId: string } | undefined {
  const segments = key.split(KEY_SEPARATOR);
  if (segments.length !== 3 || segments[0] !== POD_KEY_SEGMENT || segments[2] !== POD_HEARTBEAT_SEGMENT) {
    return undefined;
  }
  const pod = podKeyComponentSchema.safeParse(segments[1]);
  if (!pod.success || pod.data === undefined) {
    return undefined;
  }
  return { podId: pod.data };
}
