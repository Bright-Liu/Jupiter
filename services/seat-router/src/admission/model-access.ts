import { AppError } from '../errors.js';
import { matchModelPattern } from '../callers/validation.js';

/**
 * 模型授权检查（纯逻辑，specs/caller-access「模型与通道授权」、design.md §4 第 5 步）。
 *
 * 语义基线（与写入侧 validation.ts 的两个默认值对照）：
 * - 空授权列表 = 全部拒绝（fail closed）：spec「未明确授权的模型 MUST 返回 403」，
 *   绝不把「没有配置授权」解释为「允许所有模型」。这与来源白名单的空列表放行相反，两个默认值勿统一。
 * - 裸 `*` 永不命中任何模型：写入侧（isValidModelPattern）已拒绝，这里靠 matchModelPattern 的
 *   前缀逻辑再兜一层底（Task 3 交接的纵深防御），即使意外入库也不放大授权。
 * - 精确名直接比较；`foo-*` 按前缀匹配。匹配逻辑全部复用 matchModelPattern，不另写第二套。
 */

/** 请求模型未获授权时抛 403 `model_not_allowed`（授权检查在选择坐席与消耗上游额度之前完成）。 */
export function assertModelAllowed(model: string, patterns: readonly string[]): void {
  if (!matchModelPattern(model, patterns)) {
    throw new AppError(`model '${model}' is not authorized for this caller`, { code: 'model_not_allowed' });
  }
}
