import type { FastifyReply, FastifyRequest } from 'fastify';

/**
 * `POST /v1/messages` Anthropic Messages 兼容面（add-anthropic-messages-api）。
 *
 * 文件分工（design D1/D2）：
 * - anthropicCredentialNormalizer：双头凭据归一 preHandler（本文件，tasks 2.1）——
 *   挂在既有 admission 之前，把 `x-api-key` 合成为 `Authorization: Bearer`，之后全部
 *   校验（sk-seat 形态、哈希点查、caller 状态、来源 CIDR、模型 pattern）复用
 *   `createCallerAuthHook`，不为 Anthropic 复制任何密钥逻辑。
 * - 处理器工厂与终态接线（tasks 2.4/2.5、组3/组4）：本文件后续小步补齐，纯转换在
 *   anthropic-translate.ts，错误信封在 anthropic-errors.ts，回程 sink 在
 *   anthropic-sink.ts。
 *
 * 归一规则（D2）：Authorization 已存在（字符串头）时保持不动（标准 OAuth 头优先于
 * 厂商头，双头并存以 Bearer 为准，不读第二个 key）；否则 `x-api-key` 为非空字符串时
 * 改写 `request.headers.authorization = 'Bearer ' + key`（Fastify headers 是普通可变
 * 对象）；两头皆无或 x-api-key 为空时不构造，交给既有 callerAuth 抛
 * caller_api_key_required。Claude Code 两种环境变量因此都可用：ANTHROPIC_API_KEY 走
 * x-api-key，ANTHROPIC_AUTH_TOKEN 走 Bearer。
 */

/**
 * 双头凭据归一 preHandler（D2）。极简：只改写头，不做任何校验与密钥查询。
 */
export async function anthropicCredentialNormalizer(request: FastifyRequest, _reply: FastifyReply): Promise<void> {
  if (typeof request.headers.authorization === 'string') return;
  const apiKey = request.headers['x-api-key'];
  // 空白头视同缺失（D2「x-api-key 为空时不构造」）：合成 `Bearer ` 加纯空白没有意义，
  // 让缺头路径统一走 caller_api_key_required。
  if (typeof apiKey === 'string' && apiKey.trim().length > 0) {
    request.headers.authorization = `Bearer ${apiKey}`;
  }
}
