/**
 * SeatAgentDirectory（add-pool-multinode tasks 2.2/design D4）：身份 → 执行属主
 * Pod 解析的两态判定。纯模块不触网；定向派发的 baseUrl 拼装与调用归 HttpSeatAgent
 * （tasks 2.3）。
 *
 * 两态语义（design D4）：
 * - 属主映射整体未配置（空 map）→ 仅单节点回退模式：沿用现有单一 SEAT_AGENT_URL
 *   与「不区分属主」旧行为；多副本部署下该组合由部署/启动校验拒绝（不在本模块断言副本数，
 *   装配层有 seat-agent 副本数信息时 MUST 校验）。
 * - 映射已配置但某身份缺条目 → fail closed：派发侧按 model_dispatch_unavailable 503
 *   拒绝，不随机选 Pod、不回退轮询，并记 dispatch_unavailable 事件 reason=owner_unresolved
 *   （reason 词汇在 apply 期与既有事件 kind 核对，不私造契约码）。
 */
export interface SeatAgentDirectoryConfig {
  /** SEAT_AGENT_OWNER_MAP 解析产物（config.seatAgentOwnerMap）。 */
  ownerMap: Record<string, string>;
  /** SEAT_AGENT_POD_URL_TEMPLATE（config.seatAgentPodUrlTemplate）；占位符仅 {pod}。 */
  podUrlTemplate?: string;
}

/** 属主解析结果。 */
export type OwnerResolution =
  | { mode: 'single-node-fallback' }
  | { mode: 'owner'; podName: string; baseUrl: string }
  | { mode: 'fail-closed'; reason: 'owner_unresolved' | 'pod_url_template_missing' | 'pod_url_template_invalid' };

/** 模板占位符白名单：仅 {pod}；出现其他 {xxx} 占位符按非法模板拒绝（fail closed）。 */
const TEMPLATE_POD_PLACEHOLDER = /\{pod\}/g;
const TEMPLATEForeign_PLACEHOLDER = /\{(?!pod\})[a-zA-Z_]+\}/;

/**
 * 构造目录：配置在装配层传入一次，resolve 每回合调用（纯查表，无 IO）。
 * 映射非空但模板缺失/非法 → 全体 fail closed（配置错误宁可拒服务也不随机分摊）。
 */
export function createSeatAgentDirectory(config: SeatAgentDirectoryConfig): {
  resolve: (identityId: string) => OwnerResolution;
} {
  const hasOwnerMap = Object.keys(config.ownerMap).length > 0;
  let templateValid = true;
  if (hasOwnerMap) {
    templateValid =
      config.podUrlTemplate !== undefined &&
      TEMPLATE_POD_PLACEHOLDER.test(config.podUrlTemplate) &&
      !TEMPLATEForeign_PLACEHOLDER.test(config.podUrlTemplate);
    TEMPLATE_POD_PLACEHOLDER.lastIndex = 0;
  }

  return {
    resolve(identityId: string): OwnerResolution {
      if (!hasOwnerMap) {
        return { mode: 'single-node-fallback' };
      }
      if (!templateValid) {
        return {
          mode: 'fail-closed',
          reason: config.podUrlTemplate === undefined ? 'pod_url_template_missing' : 'pod_url_template_invalid',
        };
      }
      const podName = config.ownerMap[identityId];
      if (podName === undefined) {
        return { mode: 'fail-closed', reason: 'owner_unresolved' };
      }
      const baseUrl = config.podUrlTemplate!.replace(TEMPLATE_POD_PLACEHOLDER, podName);
      TEMPLATE_POD_PLACEHOLDER.lastIndex = 0;
      return { mode: 'owner', podName, baseUrl };
    },
  };
}
