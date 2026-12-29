import { AppError } from '../errors.js';
import { findMatchedModelPattern } from '../model-match.js';

/**
 * 模型授权检查（纯逻辑，specs/caller-access「模型与通道授权」、design.md §4 第 5 步）。
 *
 * 本文件是运行时正本（自 services/seat-router/src/admission/model-access.ts 逐字迁入；
 * 唯一差异是 findMatchedModelPattern 的导入路径指向本包 ../model-match.js）；
 * seat-router 侧改为 re-export，行为零变化。
 *
 * 命中时返回命中的授权 pattern（精确名或前缀 glob，如 `agy-gemini-*`），未命中抛
 * 403 `model_not_allowed`（授权检查在选择坐席与消耗上游额度之前完成）。返回值用于
 * 指标 model 标签归一化（Task 8 评审 I1）：标签值取授权 pattern 而非客户端原始
 * 模型串，基数上界 = 每 caller 授权 pattern 数 × caller 数，杜绝已注册接入方用
 * 海量互异模型名制造无界时间序列。
 *
 * 语义基线（与写入侧 validation.ts 的两个默认值对照）：
 * - 空授权列表 = 全部拒绝（fail closed）：spec「未明确授权的模型 MUST 返回 403」，
 *   绝不把「没有配置授权」解释为「允许所有模型」。这与来源白名单的空列表放行相反，两个默认值勿统一。
 * - 裸 `*` 永不命中任何模型：写入侧（isValidModelPattern）已拒绝，这里靠 matchModelPattern 的
 *   前缀逻辑再兜一层底（Task 3 交接的纵深防御），即使意外入库也不放大授权。
 * - 精确名直接比较；`foo-*` 按前缀匹配。匹配逻辑全部复用 matchModelPattern，不另写第二套。
 */

/** 请求模型未获授权时抛 403 `model_not_allowed`；命中时返回授权 pattern（见上）。 */
export function assertModelAllowed(model: string, patterns: readonly string[]): string {
  const matched = findMatchedModelPattern(model, patterns);
  if (matched === undefined) {
    // 固定文案不回显客户端提交的 model 原文（与 caller-auth「错误消息不回显提交内容」
    // 纪律对齐，评审修复）：原文是调用方可控字符串，进响应体会成为回显面、进
    // 结构化日志会成为日志投喂面。原文仅在服务端日志按既有脱敏管道出现。
    throw new AppError('requested model is not authorized for this caller', { code: 'model_not_allowed' });
  }
  return matched;
}
