/**
 * 日志与错误详情脱敏工具（assistant-adapter Task 2）。
 *
 * 来源（task-2-brief.md）：
 * - detail 落库与日志输出前必须替换敏感凭证，防止 Bearer 令牌、
 *   Google OAuth 令牌、API Key、GCP 项目号进入日志与对外错误体。
 *
 * 纪律：
 * - 只做替换、不做解析：输入原样逐行扫描，命中模式整段替换为 [REDACTED]；
 * - 多行文本逐行处理，避免跨行误匹配；唯一例外是 PEM 私钥块（起止跨行），
 *   在逐行处理前先对全文整段替换；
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
 * - `X-Goog-User-Project: <v>`：GCP 计费项目号请求头，兼容 JSON 里的引号写法；
 * - `AIza` 前缀 30 位以上：Google API Key；
 * - `refresh_token` 赋值形（`=` 或 JSON `:` 接值）：OAuth 刷新令牌；
 * - `client_secret` / `access_token` 赋值形：token 端点请求体与 Google 响应/错误体
 *   （add-ge-credential-refresh tasks 1.4）；
 * - `projects/<纯数字>`：资源名内的 GCP 数字项目号（`proj-1` 等非纯数字不受影响）；
 * - 裸形态兜底：`GOCSPX-` 开头的 client secret 与 `1//0` 开头的刷新令牌
 *   （无赋值前缀、错误描述或日志回显时命中；放最后，先让赋值模式归并）。
 */
const LINE_PATTERNS: readonly RegExp[] = [
  /authorization\s*:\s*bearer\s+[A-Za-z0-9\-._~+/=]+/gi,
  /bearer\s+[A-Za-z0-9\-._~+/=]+/gi,
  /ya29\.[A-Za-z0-9._\-]*/gi,
  /sk-[A-Za-z0-9]{16,}/gi,
  /x-goog-user-project["']?\s*:\s*["']?[A-Za-z0-9._\-]+/gi,
  /AIza[0-9A-Za-z_-]{30,}/g,
  /refresh_token["']?\s*[:=]\s*["']?[A-Za-z0-9._~+/=-]+/gi,
  /client_secret["']?\s*[:=]\s*["']?[A-Za-z0-9._~+/=-]+/gi,
  /access_token["']?\s*[:=]\s*["']?[A-Za-z0-9._~+/=-]+/gi,
  /projects\/[0-9]+/gi,
  // 裸形态最小长度：GOCSPX- 后 8 位、1//0 后 10 位——短值不替换，避免误伤普通词句。
  /\bGOCSPX-[A-Za-z0-9_\-]{8,}/g,
  /\b1\/\/0[A-Za-z0-9._~+/=-]{10,}/g,
];

/**
 * 跨行敏感模式清单，在逐行处理前对全文替换（阶段一加固 a 项）。
 *
 * PEM 私钥块起止各占一行、中间是任意多行 base64，逐行扫描无法把整段
 * 归并为一次替换；这里用 `[\s\S]*?` 跨行懒惰匹配，只有 BEGIN 与 END
 * 成对出现才替换，孤立的 BEGIN 行不吞并后续无关文本。
 */
const MULTILINE_PATTERNS: readonly RegExp[] = [
  /-----BEGIN.*PRIVATE KEY-----[\s\S]*?-----END.*PRIVATE KEY-----/g,
];

/**
 * 替换文本中的敏感凭证为 [REDACTED]。
 * 先对全文应用跨行模式（PEM 私钥块整段替换），再按换行拆分逐行应用
 * 单行模式，换行符本身保持原样。
 */
export function redactText(text: string): string {
  let whole = text;
  for (const pattern of MULTILINE_PATTERNS) {
    whole = whole.replace(pattern, REDACTED);
  }
  return whole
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
