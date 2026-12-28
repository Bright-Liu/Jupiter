/**
 * 容量侧事件 kind 常量：写入走 SchedulingEventRepository.append，读取走
 * CapacityEventRepository.listByKinds，两侧共用本集合，避免字符串散落。
 */
export const CAPACITY_EVENT_KINDS = [
  'capacity_config_updated',
  'pod_scale_requested',
  'drain_requested',
  'drain_finished',
  'drain_timeout',
  'drain_cancelled',
] as const;

/** CAPACITY_EVENT_KINDS 中任一 kind 的联合类型。 */
export type CapacityEventKind = (typeof CAPACITY_EVENT_KINDS)[number];
