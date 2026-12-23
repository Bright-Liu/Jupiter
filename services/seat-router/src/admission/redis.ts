/**
 * 准入用 Redis 客户端工厂（AdmissionRedis 类型与 create/waitFor/close 三函数）。
 *
 * 运行时正本已迁至 @jupiter/admission（shared/admission/src/admission/redis.ts）；
 * Lua 脚本内容内联为共享包 scripts.ts 常量（与历史 .lua 逐字一致，由共享包
 * lua-scripts.test.ts 锚定）。本文件改为纯 re-export，保持既有导入路径
 * （./redis.js）与消费方零改动。
 */

export { closeAdmissionRedis, createAdmissionRedis, waitForAdmissionReady } from '@jupiter/admission';
export type { AdmissionRedis } from '@jupiter/admission';
