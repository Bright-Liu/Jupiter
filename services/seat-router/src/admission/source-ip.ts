/**
 * 来源 IP 解析与白名单匹配（纯逻辑，design.md §5、specs/caller-access「来源网络限制」）。
 *
 * 运行时正本已迁至 @jupiter/admission（shared/admission/src/ip.ts，同文件含写入侧
 * 同源的 isStrictIp / isValidCidrEntry 严格口径）；本文件改为纯 re-export，
 * 保持既有导入路径（../admission/source-ip.js）与消费方零改动。
 */

export { assertSourceAllowed, isStrictIp, isValidCidrEntry, resolveSourceIp } from '@jupiter/admission';
