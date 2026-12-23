/**
 * 健康检查路由（registerHealthRoutes/HealthCheckers 与检查超时常量）。
 *
 * 运行时正本已迁至 @jupiter/admission（shared/admission/src/health/routes.ts）；
 * 本文件改为纯 re-export，保持既有导入路径（./routes.js）与消费方零改动。
 */

export { HEALTH_CHECK_TIMEOUT_MS, registerHealthRoutes } from '@jupiter/admission';
export type { HealthChecker, HealthCheckers } from '@jupiter/admission';
