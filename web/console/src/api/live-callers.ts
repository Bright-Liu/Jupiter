import {
  ADMIN_API_AUDIT_LIMIT_MAX,
  createCaller as createCallerRequest,
  createKey,
  getCaller,
  listAudit,
  listCallers,
  listKeys,
  revokeKey as revokeKeyRequest,
  updateCaller,
  type AuditEvent,
  type CreateCallerInput,
  type KeyMeta,
  type UpdateCallerInput,
} from './admin-client.js';
import {
  AdminTokenRequiredError,
  CallerCreatedKeyFailedError,
  isAdminApiError,
} from './admin-errors.js';
import { getAdminToken } from './admin-session.js';
import type {
  AdminAuditRecord,
  CallerInput,
  CallerKeyRecord,
  CallersActions,
  CallersPageData,
  CallerRecord,
  IssuedKey,
  IssueKeyInput,
} from './types.js';

/**
 * 接入方页的 live 数据与写操作（task 2.2）。
 *
 * 取数把管理 API 的线格式折算成页面类型；写操作把页面输入翻译成契约请求体。
 * mock 与 live 产出同一组页面类型，页面组件不区分数据源。
 */

/** 审计查询一次取满契约上限，尽量多带审计行回来。 */
export const AUDIT_QUERY_LIMIT = ADMIN_API_AUDIT_LIMIT_MAX;

/** ISO 时刻转展示用本地时间；null 表示从未发生。 */
export function formatAdminTime(iso: string | null | undefined): string {
  if (!iso) return '从未';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function toKeyRecord(key: KeyMeta): CallerKeyRecord {
  return {
    keyId: key.keyId,
    prefix: key.keyPrefix,
    status: key.status,
    createdAt: formatAdminTime(key.createdAt),
    lastUsed: formatAdminTime(key.lastUsedAt),
    expiresAt: key.expiresAt,
  };
}

function toAuditRecord(event: AuditEvent): AdminAuditRecord {
  return {
    auditId: event.auditId,
    actor: event.actor,
    actorRole: event.actorRole,
    action: event.action,
    callerId: event.callerId,
    keyId: event.keyId,
    correlationId: event.correlationId,
    sourceIp: event.sourceIp,
    createdAt: event.createdAt,
  };
}

/** 接入方的最近使用时间取它名下 key 的 last_used_at 最大值。 */
function lastUsedOf(keys: KeyMeta[]): string | undefined {
  const stamps = keys.flatMap((key) => (key.lastUsedAt === null ? [] : [Date.parse(key.lastUsedAt)])).filter(
    (stamp) => !Number.isNaN(stamp),
  );
  if (stamps.length === 0) return undefined;
  return formatAdminTime(new Date(Math.max(...stamps)).toISOString());
}

/**
 * 接入方页 live 取数。
 *
 * 列表接口不带模型授权，所以对每个接入方再取一次详情；key 元数据按接入方逐个取。
 * 审计查询与列表并行：ops 凭证查审计会得到 403 admin_forbidden，这是预期行为，
 * 客户端已据此把角色降为只读，这里把审计置空而不是让整页失败。
 */
export async function loadLiveCallers(): Promise<CallersPageData> {
  if (getAdminToken() === null) throw new AdminTokenRequiredError();

  const [summaries, audit] = await Promise.all([
    listCallers(),
    listAudit({ limit: AUDIT_QUERY_LIMIT }).then(
      (events) => events.map(toAuditRecord),
      (error: unknown) => {
        if (isAdminApiError(error) && error.code === 'admin_forbidden') return null;
        throw error;
      },
    ),
  ]);

  const loaded = await Promise.all(
    summaries.map(async (summary) => {
      const [detail, keys] = await Promise.all([getCaller(summary.callerId), listKeys(summary.callerId)]);
      return { detail, keys };
    }),
  );

  const callers: CallerRecord[] = loaded.map(({ detail, keys }) => ({
    callerId: detail.callerId,
    displayName: detail.displayName,
    owner: detail.owner,
    keys: keys.map(toKeyRecord),
    allowedModels: detail.modelPatterns,
    rpm: detail.rpmLimit,
    concurrency: detail.maxConcurrency,
    allowedCidrs: detail.allowedCidrs,
    enabled: detail.status === 'enabled',
    lastUsed: lastUsedOf(keys),
  }));

  return {
    stats: {
      instances: callers.length,
      activeKeys: loaded.reduce((count, { keys }) => count + keys.filter((k) => k.status === 'active').length, 0),
    },
    callers,
    audit,
  };
}

/** 页面输入转成契约请求体：字段名与 CreateCallerInput 一致，列表字段拷贝一份避免被外部改动。 */
function toWireInput(input: CallerInput): Omit<CreateCallerInput, 'callerId'> {
  return {
    displayName: input.displayName,
    owner: input.owner,
    modelPatterns: [...input.modelPatterns],
    rpmLimit: input.rpmLimit,
    maxConcurrency: input.maxConcurrency,
    allowedCidrs: [...input.allowedCidrs],
  };
}

/** 签发一把 key：POST /admin/v1/callers/{callerId}/keys，明文只在响应里出现一次。 */
async function issueKey(callerId: string, key: IssueKeyInput): Promise<IssuedKey> {
  const created = await createKey(callerId, key.expiresAt !== undefined ? { expiresAt: key.expiresAt } : {});
  return { keyId: created.keyId, prefix: created.keyPrefix, secret: created.secret, expiresAt: created.expiresAt };
}

/** 接入方页的 live 写操作。 */
export const liveCallersActions: CallersActions = {
  async createCaller(callerId, input, key) {
    await createCallerRequest({ callerId, ...toWireInput(input) });
    try {
      return await issueKey(callerId, key);
    } catch (cause) {
      // 接入方已经落库，key 没签出来：调用方要提示管理员补发，不能当成整单失败
      throw new CallerCreatedKeyFailedError(callerId, cause);
    }
  },

  async updateCaller(callerId, input) {
    const patch: UpdateCallerInput = toWireInput(input);
    await updateCaller(callerId, patch);
  },

  async setCallerEnabled(callerId, enabled) {
    await updateCaller(callerId, { status: enabled ? 'enabled' : 'disabled' });
  },

  issueKey,

  async revokeKey(callerId, keyId) {
    await revokeKeyRequest(callerId, keyId);
  },
};
