/**
 * RPM 滑动窗口限制器（RpmConsumer/RpmLimiter/createRpmGuardHook 及消费结果类型）。
 *
 * 运行时正本已迁至 @jupiter/admission（shared/admission/src/admission/rpm-limiter.ts）；
 * 本文件改为纯 re-export，保持既有导入路径（./rpm-limiter.js）与消费方零改动。
 */

export { createRpmGuardHook, RpmLimiter } from '@jupiter/admission';
export type { ConsumeResult, RpmConsumer, RpmGuardHook } from '@jupiter/admission';
