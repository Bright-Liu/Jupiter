/**
 * node:crypto 的浏览器占位。
 *
 * 仅因 @jupiter/contracts 统一出口引入 session-keys（服务端会话缓存键，用
 * node:crypto 做哈希）而存在；控制台不调用任何 node:crypto 能力，一旦被调用
 * 立即抛错而不是静默返回错误结果。
 */
export function createHash(): never {
  throw new Error('node:crypto 仅在服务端可用（contracts session-keys 为服务端模块）');
}
