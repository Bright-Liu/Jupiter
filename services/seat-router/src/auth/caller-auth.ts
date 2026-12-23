/**
 * 接入方 Bearer APIKey 鉴权 preHandler（createCallerAuthHook 及依赖/钩子类型）。
 *
 * 运行时正本已迁至 @jupiter/admission（shared/admission/src/auth/caller-auth.ts，
 * 仓库依赖按结构化接口注入）；本文件改为纯 re-export，保持既有导入路径
 * （./caller-auth.js）与消费方零改动。fastify 的 FastifyRequest 类型扩充
 * （caller/apiKeyId/callerModelPatterns）随共享包 d.ts 全局生效。
 */

export { createCallerAuthHook } from '@jupiter/admission';
export type { CallerAuthDeps, CallerAuthHook } from '@jupiter/admission';
