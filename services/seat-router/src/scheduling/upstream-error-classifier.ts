/**
 * 上游错误分类器（tasks.md 3.1：可配置的配额类/限速类 429 与 403 四分类）。
 *
 * 输入是上游响应的 httpStatus 与错误文本（errorClass / message），输出八类判定
 * （UpstreamErrorKind）。匹配规则：errorClass 与 message 各自做子串包含
 * （两者独立匹配，不拼接，避免跨字段拼缝造成误命中），大小写不敏感。
 *
 * 规则来源与可配置性（design D5：GE 实际错误形态待 E3 核实，分类规则必须可配置）：
 * - 生产规则来自 scheduling_policy JSON 的 `classification` 键，由调用方读出后传入 rules。
 * - 策略里没有 classification 键时，调用方传 fault-handler.ts 导出的
 *   DEFAULT_CLASSIFICATION_RULES（代码内默认表）。默认表里的样本名
 * （RESOURCE_EXHAUSTED / QuotaFailure / RATE_LIMIT_EXCEEDED 等）来自 design D5；
 *   E3 核实后只改配置，不改本文件。
 *
 * 判定顺序（优先级固定，不随规则内容变化）：
 * 1. 5xx 一律 server_5xx，先于一切模式匹配——spec 红线「Google 5xx MUST NOT 被当作用户
 *    额度耗尽」，哪怕消息里出现配额字样也不能判 quota_429。
 * 2. 429 先判配额类再判限速类（与分类 union 声明顺序一致）；都未命中 → unknown。
 * 3. 403 按条款→认证→模型白名单拒绝→人机验证顺序判（与 union 声明顺序一致）；未命中 → unknown。
 * 4. 其余状态码（含 4xx 其他码与 1xx/2xx/3xx）→ unknown。本分类器不判断 401/429 之外的
 *    状态码语义，调用方不应把非 429/403 的结果送进处置器。
 *
 * unknown 的纪律（spec「未知类别只记录不误判」归消费方执行）：本函数只产出判定，不迁移
 * 任何状态；消费方（FaultHandler.handle429）对 unknown 只追加台账事件，不动 PG/Redis。
 *
 * 防御：空字符串或纯空白的模式一律跳过——'' 是任何字符串的子串，留着会让一条空配置
 * 把所有错误判成同一类。
 */

/** 上游错误八类判定。429 两类、403 四类、5xx 一类、兜底 unknown。 */
export type UpstreamErrorKind =
  | 'quota_429'
  | 'rate_limit_429'
  | 'tos_403'
  | 'auth_403'
  | 'model_deny_403'
  | 'human_verification_403'
  | 'server_5xx'
  | 'unknown';

/** 分类规则：六组模式数组，键与分类一一对应。生产值来自 scheduling_policy JSON。 */
export interface ClassificationRules {
  quota429Patterns: string[];
  rateLimit429Patterns: string[];
  tos403Patterns: string[];
  auth403Patterns: string[];
  modelDeny403Patterns: string[];
  humanVerification403Patterns: string[];
}

/** classifyUpstreamError 的输入：状态码、可选错误文本与规则表（必填，默认表由调用方传）。 */
export interface ClassifyUpstreamErrorInput {
  httpStatus: number;
  /** 上游错误类别名（如 gRPC status 或 error.code 字符串），可缺省。 */
  errorClass?: string;
  /** 上游错误消息文本，可缺省。 */
  message?: string;
  rules: ClassificationRules;
}

/** 判断任一模式是否为 errorClass 或 message 的大小写不敏感子串。 */
function matchesAny(
  patterns: readonly string[],
  errorClass: string | undefined,
  message: string | undefined
): boolean {
  const cls = errorClass?.toLowerCase();
  const msg = message?.toLowerCase();
  return patterns.some((pattern) => {
    const needle = pattern.toLowerCase();
    if (needle.trim().length === 0) return false; // 空模式防御：'' 子串命中一切文本。
    return (cls !== undefined && cls.includes(needle)) || (msg !== undefined && msg.includes(needle));
  });
}

/** 上游错误分类：纯函数，无 IO、无状态副作用。返回形状固定为 { kind }。 */
export function classifyUpstreamError(input: ClassifyUpstreamErrorInput): { kind: UpstreamErrorKind } {
  const { httpStatus, errorClass, message, rules } = input;

  // 5xx 先于一切模式匹配：上游故障绝不被判成配额用完或条款冻结（spec 场景「上游 5xx」）。
  if (httpStatus >= 500 && httpStatus <= 599) {
    return { kind: 'server_5xx' };
  }

  if (httpStatus === 429) {
    if (matchesAny(rules.quota429Patterns, errorClass, message)) return { kind: 'quota_429' };
    if (matchesAny(rules.rateLimit429Patterns, errorClass, message)) return { kind: 'rate_limit_429' };
    return { kind: 'unknown' };
  }

  if (httpStatus === 403) {
    if (matchesAny(rules.tos403Patterns, errorClass, message)) return { kind: 'tos_403' };
    if (matchesAny(rules.auth403Patterns, errorClass, message)) return { kind: 'auth_403' };
    if (matchesAny(rules.modelDeny403Patterns, errorClass, message)) return { kind: 'model_deny_403' };
    if (matchesAny(rules.humanVerification403Patterns, errorClass, message)) {
      return { kind: 'human_verification_403' };
    }
    return { kind: 'unknown' };
  }

  return { kind: 'unknown' };
}
