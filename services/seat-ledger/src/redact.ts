/**
 * 文本脱敏（tasks 4.1 / design.md D12）。
 *
 * seat-ledger 的日志边界：请求体、查询串、Authorization 头不进任何日志
 * （logger redact + 自定义 serializers 双保险）；本函数兜底错误消息文本——
 * PG/网络错误消息可能携带连接串（含口令）或令牌片段，序列化前先打码。
 */

/** 打码占位符。 */
export const REDACTED = '***';

/** 带凭证的 URL：scheme 后的 userinfo（user:password@）整体打码。 */
const URL_CREDENTIALS = /\b\w+:\/\/[^/@\s]+:[^@\s]+@/g;

/** Bearer 令牌：Bearer 后的 token 值打码（大小写均可）。 */
const BEARER_TOKEN = /(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi;

/** 脱敏一段可能进日志的错误文本。纯函数，不抛错。 */
export function redactText(text: string): string {
  return text
    .replace(URL_CREDENTIALS, (match) => {
      const schemeEnd = match.indexOf('://');
      return `${match.slice(0, schemeEnd + 3)}${REDACTED}:${REDACTED}@`;
    })
    .replace(BEARER_TOKEN, `$1${REDACTED}`);
}
