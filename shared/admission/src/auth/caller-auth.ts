import type { FastifyReply, FastifyRequest } from 'fastify';

import { resolveSourceIp, assertSourceAllowed } from '../ip.js';
import { API_KEY_RANDOM_LENGTH, API_KEY_TEMPLATE_PREFIX, hashApiKeySecret, secureEqual } from '../api-key-hash.js';
import { AppError } from '../errors.js';

/**
 * 接入方 Bearer APIKey 鉴权 preHandler（specs/caller-access「Bearer 鉴权与错误响应」、design.md §3/§4）。
 *
 * 本文件是运行时正本（自 services/seat-router/src/auth/caller-auth.ts 逐字迁入）；
 * seat-router 侧改为 re-export，行为零变化。类型依赖按结构化接口注入（不搬运仓库实现类）：
 * - ApiKeyStore / CallerStore 只声明鉴权实际调用的仓库成员（findByHash/touchLastUsed、
 *   findById/listModelPatterns），seat-router 的 ApiKeyRepository / CallerRepository 类
 *   结构化满足接口（typecheck 证明），集成测试注入与装配零改动；
 * - ApiKeyRecord / CallerRecord / CallerModelPattern 按两个 repository 的同名类型逐字段
 *   抄结构化形状；
 * - resolveSourceIp/assertSourceAllowed 改从本包 ../ip.js 导入；API_KEY_TEMPLATE_PREFIX 等
 *   四个名字改从本包 ../api-key-hash.js 导入。
 *
 * 处理顺序对应 design.md §4 第 2–4 步（模型授权与 RPM 属于路由/后续任务）：
 * 1. 解析 `Authorization: Bearer <APIKey>`；
 * 2. SHA-256 后按哈希查库（key_id 只是定位辅助，鉴权唯一依据是哈希）；
 * 3. 校验 key 状态与过期时间、caller 状态；
 * 4. 解析真实来源 IP 并检查 caller 的 CIDR 白名单。
 *
 * 安全边界：
 * - 不区分「key 不存在」「哈希不匹配」「已吊销」「已过期」：统一 401 `caller_api_key_invalid` 与
 *   同一条消息，防止枚举（spec：鉴权失败响应 MUST NOT 携带可用于枚举密钥的细节）。
 * - 缺少 Authorization 头单独返回 401 `caller_api_key_required`（spec「缺少凭证」场景）。
 * - 响应与日志不落 key 明文或哈希；错误消息不回显提交内容。
 * - 每次请求都读 key 与 caller 当前状态，不做任何缓存（spec：停用与吊销立即生效；
 *   design §3：一期以点查成本换立即生效，瓶颈出现后再设计带失效通知的缓存）。
 * - last_used_at 复用 ApiKeyRepository.touchLastUsed 的每 key 每分钟一次节流（design §2），
 *   不在鉴权路径上引入第二次写节流；写入失败只影响统计，不阻断请求。
 * - 鉴权存储不可达时 fail closed：503 `admission_store_unavailable` + Retry-After
 *   （spec「准入基础设施故障」：不能用过期缓存绕过停用状态，也不默默放行）。
 */

/** api_keys 表 status 的取值（表上 CHECK 约束保证，结构化形状照抄 key-repository.ts）。 */
export type ApiKeyStatus = 'active' | 'revoked';

/** api_keys 表的完整读取形状（照抄 key-repository.ts 的 ApiKeyRecord 字段）。 */
export interface ApiKeyRecord {
  keyId: string;
  callerId: string;
  keyPrefix: string;
  keyHash: string;
  status: ApiKeyStatus;
  expiresAt: Date | null;
  lastUsedAt: Date | null;
  createdAt: Date;
  revokedAt: Date | null;
}

/** callers 表 status 的取值（结构化形状照抄 caller-repository.ts）。 */
export type CallerStatus = 'enabled' | 'disabled';

/** callers 表的完整读取形状（照抄 caller-repository.ts 的 CallerRecord 字段）。 */
export interface CallerRecord {
  callerId: string;
  displayName: string;
  owner: string;
  status: CallerStatus;
  rpmLimit: number;
  maxConcurrency: number;
  allowedCidrs: string[];
  createdAt: Date;
  updatedAt: Date;
}

/** caller_models 的一行授权形状（照抄 caller-repository.ts 的 CallerModelPattern 字段）。 */
export interface CallerModelPattern {
  callerId: string;
  pattern: string;
  createdAt: Date;
}

/** 鉴权对 api_keys 仓储的最小使用面（照实际调用抽形；测试可注入桩实现）。 */
export interface ApiKeyStore {
  findByHash(keyHash: string): Promise<ApiKeyRecord | null>;
  touchLastUsed(keyId: string, now: Date): Promise<ApiKeyRecord | null>;
}

/** 鉴权对 callers 仓储的最小使用面（照实际调用抽形；测试可注入桩实现）。 */
export interface CallerStore {
  findById(callerId: string): Promise<CallerRecord | null>;
  listModelPatterns(callerId: string): Promise<CallerModelPattern[]>;
}

/** 成功后写入请求上下文的接入方身份。 */
declare module 'fastify' {
  interface FastifyRequest {
    /**
     * 命中的接入方记录。callerAuth 成功返回时状态已校验为 enabled；
     * 校验失败而抛错的路径（key 过期、停用、来源拒绝）也可能携带身份，仅供
     * 可观测归因（拒绝指标按 caller_id 分类），下游准入钩子在抛错后不会运行。
     */
    caller?: CallerRecord;
    /** 命中的 APIKey 的 key_id（UUID，非秘密）。 */
    apiKeyId?: string;
    /** 该接入方的模型授权 pattern 列表（鉴权时顺带加载，路由直接消费，避免二次查询）。 */
    callerModelPatterns?: string[];
  }
}

export interface CallerAuthDeps {
  keys: ApiKeyStore;
  callers: CallerStore;
  /** 可信代理网段（TRUSTED_PROXY_CIDRS，默认空）。XFF 只在来源命中这些网段时被采信。 */
  trustedProxyCidrs: readonly string[];
}

/** 鉴权 preHandler 的形态；由 registerModelsRoutes 等组合进路由的 preHandler 链。 */
export type CallerAuthHook = (request: FastifyRequest, reply: FastifyReply) => Promise<void>;

/** 密钥明文形态：sk-seat-<key_id 去连字符的 32 位 hex>.<43 位 base64url>。 */
const SECRET_FORMAT = new RegExp(
  `^${API_KEY_TEMPLATE_PREFIX}[0-9a-f]{32}\\.[A-Za-z0-9_-]{${API_KEY_RANDOM_LENGTH}}$`
);

/** 所有「凭证不可用」路径共用的 401（不区分原因，防枚举）。 */
function invalidKey(): AppError {
  return new AppError('invalid caller API key', { code: 'caller_api_key_invalid' });
}

/** 缺少 Authorization 头（spec「缺少凭证」场景）。 */
function missingKey(): AppError {
  return new AppError('caller API key required', { code: 'caller_api_key_required' });
}

/** 准入依赖（PostgreSQL）不可达：fail closed 返回 503 并携带 Retry-After。 */
function storeUnavailable(cause: unknown): AppError {
  return new AppError('admission store is unavailable', { code: 'admission_store_unavailable', cause });
}

/** 创建接入方鉴权 preHandler。仓库依赖注入，便于测试替换。 */
export function createCallerAuthHook(deps: CallerAuthDeps): CallerAuthHook {
  const { keys, callers, trustedProxyCidrs } = deps;

  return async function callerAuthHook(request: FastifyRequest, _reply: FastifyReply): Promise<void> {
    const header = request.headers.authorization;
    if (typeof header !== 'string' || header.length === 0) throw missingKey();
    // 有 Authorization 头但不是「Bearer <token>」形态：按格式错误处理（401 caller_api_key_invalid）。
    const bearer = /^Bearer (\S+)$/.exec(header);
    if (!bearer) throw invalidKey();
    const presented = bearer[1];
    // 明文形态不符的 token 不可能入库（生成格式固定）：先挡掉，省一次哈希与点查；响应与未知 key 完全一致。
    if (presented === undefined || !SECRET_FORMAT.test(presented)) throw invalidKey();

    try {
      const keyHash = hashApiKeySecret(presented);
      const record = await keys.findByHash(keyHash);
      // design §3：查到记录后再做一次恒定时间比较，哈希比对不区分失败原因。
      if (!record || !secureEqual(record.keyHash, keyHash)) throw invalidKey();
      if (record.status !== 'active') throw invalidKey();
      if (record.expiresAt !== null && record.expiresAt.getTime() <= Date.now()) throw invalidKey();

      const caller = await callers.findById(record.callerId);
      // key 必有所属 caller（外键保证）；查不到属于数据异常，同样 fail closed 按 401 处理。
      if (!caller) throw invalidKey();
      // 身份命中即挂载（早于状态/来源校验）：401 过期、403 停用、403 来源拒绝等拒绝路径
      // 也需要按 caller_id 归因（spec「按接入方查看拒绝指标」）。这些路径随抛错终止，
      // 下游钩子不会运行；能消费 caller 的生产路径都在全部校验通过之后。
      request.caller = caller;
      request.apiKeyId = record.keyId;
      if (caller.status !== 'enabled') {
        throw new AppError('caller is disabled', { code: 'caller_disabled' });
      }

      // design §4 第 4 步：先解析真实来源 IP（可信代理感知），再查 caller 的来源白名单。
      const sourceIp = resolveSourceIp(request.ip, request.headers['x-forwarded-for'], trustedProxyCidrs);
      assertSourceAllowed(sourceIp, caller.allowedCidrs);

      const patterns = await callers.listModelPatterns(record.callerId);
      const modelPatterns = patterns.map((pattern) => pattern.pattern);

      // 最近使用时间：每 key 每分钟最多一次（仓库内节流）。统计性质的写入，失败不阻断模型流量。
      await keys.touchLastUsed(record.keyId, new Date()).catch(() => undefined);

      request.callerModelPatterns = modelPatterns;
    } catch (error) {
      if (error instanceof AppError) throw error;
      // 数据库不可达等基础设施故障：拒绝新请求（503），绝不降级放行（spec「准入基础设施故障」）。
      throw storeUnavailable(error);
    }
  };
}
