/**
 * 错误码目录（跨服务契约）。
 *
 * 来源（design.md D3）：
 * - add-platform-foundation SDD Task 1 产物 `services/seat-router/src/errors.ts`
 *   （AppErrorCode 联合类型、STATUS_BY_CODE、RETRYABLE_CODES）；
 * - caller-access spec「Bearer 鉴权与错误响应」「每分钟请求数限制」等场景定义的稳定错误码。
 *
 * 纪律：
 * - 一致性校验测试（test/error-codes.test.ts）逐项比对上述实现的码集合、HTTP 状态
 *   与 Retry-After 集合，两处漂移即测试失败。
 * - `draft: true` 的条目是后续通道 change 的预留位，不属于可用错误码集合，
 *   服务实现 MUST NOT 使用；对应能力落地时在本包走 OpenSpec 变更评审后转正。
 */

import { z } from 'zod';

/** 错误码归属：platform=准入与平台公共层；channel1=通道一 Assistant 查询池；channel2=通道二 agy 周池（§6.3）。 */
export const ERROR_CHANNEL_VALUES = ['platform', 'channel1', 'channel2'] as const;
export type ErrorChannel = (typeof ERROR_CHANNEL_VALUES)[number];

/**
 * 重试语义：
 * - `retry_after`：响应 MUST 携带秒级 `Retry-After` 头（429 错误一律要求，见 caller-access spec）；
 * - `none`：不携带 Retry-After，调用方不得据此重试；
 * - `undecided`：仅允许 draft 条目使用，语义待归属 change 定案。
 */
export const RETRY_SEMANTIC_VALUES = ['retry_after', 'none', 'undecided'] as const;
export type RetrySemantic = (typeof RETRY_SEMANTIC_VALUES)[number];

/** 单条错误码目录条目。 */
export const errorCodeEntrySchema = z.object({
  /** 稳定错误码，snake_case，进入 OpenAI 兼容 error 对象。 */
  code: z.string().regex(/^[a-z][a-z0-9_]*$/, '错误码必须是小写 snake_case'),
  httpStatus: z.number().int().min(400).max(599),
  retry: z.enum(RETRY_SEMANTIC_VALUES),
  channel: z.enum(ERROR_CHANNEL_VALUES),
  draft: z.boolean(),
  /** 一句话语义，写清触发条件，供控制台与文档直接引用。 */
  description: z.string().min(1),
});
export type ErrorCodeEntry = z.infer<typeof errorCodeEntrySchema>;

/**
 * 错误码目录。非 draft 部分与 seat-router 已实现错误类型逐项一致；
 * draft 部分是通道一/通道二预留码，来自生产设计篇 §6.3 的调度形态，尚未有服务实现。
 */
export const ERROR_CODE_CATALOG: readonly ErrorCodeEntry[] = [
  {
    code: 'caller_api_key_required',
    httpStatus: 401,
    retry: 'none',
    channel: 'platform',
    draft: false,
    description: '模型请求未携带 Authorization Bearer 凭证',
  },
  {
    code: 'caller_api_key_invalid',
    httpStatus: 401,
    retry: 'none',
    channel: 'platform',
    draft: false,
    description: 'APIKey 未知、已吊销或已过期；不区分不存在与不匹配以防枚举',
  },
  {
    code: 'caller_disabled',
    httpStatus: 403,
    retry: 'none',
    channel: 'platform',
    draft: false,
    description: '接入方被停用',
  },
  {
    code: 'model_not_allowed',
    httpStatus: 403,
    retry: 'none',
    channel: 'platform',
    draft: false,
    description: '请求的模型不在该接入方授权范围',
  },
  {
    code: 'source_ip_not_allowed',
    httpStatus: 403,
    retry: 'none',
    channel: 'platform',
    draft: false,
    description: '来源地址不在接入方白名单网段内',
  },
  {
    code: 'caller_rpm_limit_exceeded',
    httpStatus: 429,
    retry: 'retry_after',
    channel: 'platform',
    draft: false,
    description: '接入方每分钟请求数超限，携带秒级 Retry-After',
  },
  {
    code: 'caller_concurrency_limit_exceeded',
    httpStatus: 429,
    retry: 'retry_after',
    channel: 'platform',
    draft: false,
    description: '接入方并发回合数超限，携带秒级 Retry-After',
  },
  {
    code: 'admission_store_unavailable',
    httpStatus: 503,
    retry: 'retry_after',
    channel: 'platform',
    draft: false,
    description: '限流或鉴权共享存储不可用，准入 fail closed，携带秒级 Retry-After',
  },
  {
    code: 'model_dispatch_not_implemented',
    httpStatus: 501,
    retry: 'none',
    channel: 'platform',
    draft: false,
    description: '准入通过但真实模型转发尚未接入（规划内占位）',
  },
  {
    code: 'model_dispatch_unavailable',
    httpStatus: 503,
    retry: 'retry_after',
    channel: 'channel2',
    draft: false,
    description: '派发时无可用坐席身份（池空或候选全部不可用），可按 Retry-After 稍后重试',
  },
  {
    code: 'model_dispatch_upstream_error',
    httpStatus: 502,
    retry: 'none',
    channel: 'channel2',
    draft: false,
    description: '上游执行面（seat-agent/agy）返回错误或不可达，本次派发失败',
  },
  {
    code: 'model_dispatch_timeout',
    httpStatus: 504,
    retry: 'none',
    channel: 'channel2',
    draft: false,
    description: '上游回合执行超出时限被终止，本次派发失败',
  },
  {
    code: 'image_input_unsupported',
    httpStatus: 400,
    retry: 'none',
    channel: 'channel2',
    draft: false,
    description:
      '图像输入不是白名单 data URI 形态（远程 http(s) URL、MIME 不在 png/jpeg/webp/gif 白名单或 data 段无法解码）；远程抓取与 SSRF 防护由 add-multimodal-image-input 后续承接',
  },
  {
    code: 'payg_budget_exceeded',
    httpStatus: 503,
    retry: 'none',
    channel: 'platform',
    draft: false,
    description:
      'PAYG 付费兜底预算闸门拒绝：本次兜底将超出 fallback policy 的日/月 token 或请求上限，调用前硬停；窗口重置或管理员调额后可重试',
  },
  {
    code: 'internal_error',
    httpStatus: 500,
    retry: 'none',
    channel: 'platform',
    draft: false,
    description: '未分类服务端错误',
  },
  {
    code: 'unsupported_content',
    httpStatus: 400,
    retry: 'none',
    channel: 'platform',
    draft: false,
    description: '消息含无法安全降级的 content 块（如图像/未知块类型）',
  },
  {
    code: 'daily_quota_exhausted',
    httpStatus: 429,
    retry: 'retry_after',
    channel: 'channel1',
    draft: true,
    description: '通道一日池当日额度耗尽，停派新会话，次日窗口重置自动恢复（§6.3）；Retry-After 拟按重置时刻估算',
  },
  {
    code: 'identity_unavailable',
    httpStatus: 503,
    retry: 'undecided',
    channel: 'channel2',
    draft: true,
    description: '通道二无可用坐席身份（全部在冷却/冻结或并发已满）；快速失败还是排队语义待调度 change 定案',
  },
  {
    code: 'channel_frozen_by_tos',
    httpStatus: 503,
    retry: 'none',
    channel: 'channel2',
    draft: true,
    description: '条款类 403 触发整条通道熔断，所有路由返回 503，人工确认后恢复（§6.2）',
  },
];

/** 可用错误码集合：目录中所有非 draft 条目。服务实现只能从这里取码。 */
export const AVAILABLE_ERROR_CODES: readonly string[] = ERROR_CODE_CATALOG.filter((e) => !e.draft).map(
  (e) => e.code,
);

const availableErrorCodeSet: ReadonlySet<string> = new Set(AVAILABLE_ERROR_CODES);

/** 可用错误码校验：draft 码与未登记码都不通过。 */
export const errorCodeSchema = z.string().refine(
  (code) => availableErrorCodeSet.has(code),
  { message: `错误码不在可用集合内（draft 码不可用），可用集合：${AVAILABLE_ERROR_CODES.join(', ')}` },
);

/** 按 code 查目录条目；未登记码返回 undefined。 */
export function findErrorCodeEntry(code: string): ErrorCodeEntry | undefined {
  return ERROR_CODE_CATALOG.find((e) => e.code === code);
}

/** 目录自检：code 唯一。导入即校验，重复直接抛错。 */
function assertUniqueCodes(catalog: readonly ErrorCodeEntry[]): void {
  const seen = new Set<string>();
  for (const entry of catalog) {
    if (seen.has(entry.code)) {
      throw new Error(`错误码目录存在重复 code：${entry.code}`);
    }
    seen.add(entry.code);
  }
}
assertUniqueCodes(ERROR_CODE_CATALOG);
