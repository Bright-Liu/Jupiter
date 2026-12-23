/**
 * 完整准入链（createAdmissionHook/attachLeaseReleaseHooks 及依赖/钩子类型）。
 *
 * 运行时正本已迁至 @jupiter/admission（shared/admission/src/admission/pipeline.ts）；
 * 本文件改为纯 re-export，保持既有导入路径（./pipeline.js）与消费方零改动。
 * fastify 的 FastifyRequest 类型扩充（concurrencyLease 等）随共享包 d.ts 全局生效。
 */

export { attachLeaseReleaseHooks, createAdmissionHook } from '@jupiter/admission';
export type { AdmissionDeps, AdmissionHook } from '@jupiter/admission';
