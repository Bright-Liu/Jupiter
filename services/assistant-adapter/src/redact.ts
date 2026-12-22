/**
 * 日志与错误详情脱敏工具（assistant-adapter Task 2）。
 *
 * 来源（task-2-brief.md）：
 * - detail 落库与日志输出前必须替换敏感凭证，防止 Bearer 令牌、
 *   Google OAuth 令牌、API Key、GCP 项目号进入日志与对外错误体。
 *
 * 纪律：
 * - 只做替换、不做解析：输入原样逐行扫描，命中模式整段替换为 [REDACTED]；
 * - 多行文本逐行处理，避免跨行误匹配；
 * - 新增脱敏模式时必须先补失败测试再实现。
 */

/** 统一替换占位符。 */
const REDACTED = '[REDACTED]';

/**
 * 单行内的敏感模式清单，按声明顺序依次替换。
 *
 * - `Authorization: Bearer <t>`：OpenAI 风格鉴权头，令牌取 RFC 6750 b64token 字符集；
 * - 独立 `Bearer <t>`：兜底捕获不带 Authorization 前缀的 Bearer 令牌；
 * - `ya29.<tail>`：Google OAuth 访问令牌前缀，尾部允许空（裸前缀也替换）；
 * - `sk-` 开头 16 位以上字母数字：OpenAI 风格 API Key；
 * - `X-Goog-User-Project: <v>`：GCP 计费项目号请求头，兼容 JSON 里的引号写法。
 */
const LINE_PATTERNS: readonly RegExp[] = [
  /authorization\s*:\s*bearer\s+[A-Za-z0-9\-._~+/=]+/gi,
  /bearer\s+[A-Za-z0-9\-._~+/=]+/gi,
  /ya29\.[A-Za-z0-9._\-]*/gi,
  /sk-[A-Za-z0-9]{16,}/gi,
  /x-goog-user-project["']?\s*:\s*["']?[A-Za-z0-9._\-]+/gi,
];

/**
 * 替换文本中的敏感凭证为 [REDACTED]。
 * 多行文本按换行拆分逐行处理后再拼回，换行符本身保持原样。
 */
export function redactText(text: string): string {
  return text
    .split('\n')
    .map((line) => {
      let result = line;
      for (const pattern of LINE_PATTERNS) {
        result = result.replace(pattern, REDACTED);
      }
      return result;
    })
    .join('\n');
}
