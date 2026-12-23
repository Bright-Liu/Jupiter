/**
 * 模型授权检查（assertModelAllowed）。
 *
 * 运行时正本已迁至 @jupiter/admission（shared/admission/src/admission/model-access.ts）；
 * 本文件改为纯 re-export，保持既有导入路径（./model-access.js）与消费方零改动。
 */

export { assertModelAllowed } from '@jupiter/admission';
