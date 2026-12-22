/**
 * 关联 ID 约定（跨服务契约）。
 *
 * 来源（design.md D3）：
 * - add-platform-foundation specs/caller-access「请求关联与审计维度」，及实施计划任务 5.1；
 * - 已实现代码 `services/seat-router/src/correlation.ts`（本契约与其保持一致，
 *   test/correlation.test.ts 做常量级一致性校验）；
 * - E6 结论（New API 源码 65e80c796 核实，2026-12-22）：上游响应头 `X-Oneapi-Request-Id`
 *   会落入 New API `logs.upstream_request_id`，其值即平台返回的 correlation_id。
 *   E6 外部验收（foundation SDD Task 11）待执行，最终以验收为准。
 *
 * 语义：
 * - `correlation_id`：平台内一次逻辑请求的关联标识。请求头 `X-Request-Id` 可传入，
 *   合法则采纳，否则生成 `req_<uuid>`；同一个值经响应头 `X-Oneapi-Request-Id` 返回。
 * - `attempt_id`：单次上游尝试的标识，每次换号另记，格式 `att_<uuid>`。
 * - `new_api_request_id`：New API 侧请求标识，能取得时记录；按 E6 结论通常等于 correlation_id。
 */

import { z } from 'zod';

/** 采纳调用方传入关联 ID 的请求头。 */
export const REQUEST_ID_HEADER = 'x-request-id';

/** 返回关联 ID 的响应头（与 New API 的请求标识字段同名同值，见 E6 结论）。 */
export const ONEAPI_REQUEST_ID_HEADER = 'x-oneapi-request-id';

/**
 * 关联 ID 字符约束（caller-access spec）：8-128 个字符，
 * 仅含字母数字与 `._:-`。生成值与传入值都必须满足。
 */
export const CORRELATION_ID_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/;

/** 平台生成的关联 ID 前缀。 */
export const CORRELATION_ID_PREFIX = 'req_';

/** 单次上游尝试标识前缀，每次换号另记。 */
export const ATTEMPT_ID_PREFIX = 'att_';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** attempt_id 完整形态：`att_<uuid>`。 */
export const ATTEMPT_ID_PATTERN = new RegExp(`^${ATTEMPT_ID_PREFIX}${UUID_PATTERN.source.slice(1, -1)}$`);

/** correlation_id 校验 schema。 */
export const correlationIdSchema = z.string().regex(CORRELATION_ID_PATTERN);

/** attempt_id 校验 schema。 */
export const attemptIdSchema = z.string().regex(ATTEMPT_ID_PATTERN);

/** New API 请求标识校验：非空、不超过 128 字符；形态由 New API 侧决定，不做更严约束。 */
export const newApiRequestIdSchema = z.string().min(1).max(128);

/** 单次上游尝试的关联标识组：坐席尝试记录（台账事件、attempt 级日志）按此登记。 */
export const attemptCorrelationSchema = z
  .object({
    correlation_id: correlationIdSchema,
    attempt_id: attemptIdSchema,
    new_api_request_id: newApiRequestIdSchema.optional(),
  })
  .strict();
export type AttemptCorrelation = z.infer<typeof attemptCorrelationSchema>;

/** 判断外部传入值是否为合法关联 ID（与 seat-router 实现同语义）。 */
export function isLegalCorrelationId(value: unknown): value is string {
  return typeof value === 'string' && CORRELATION_ID_PATTERN.test(value);
}
