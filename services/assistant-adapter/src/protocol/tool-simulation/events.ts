/**
 * 工具模拟本地结构化事件（add-adapter-tool-simulation design D8）。
 *
 * 跨服务契约冻结纪律：本能力不新增 shared/contracts 台账字段、错误码或
 * Prometheus 指标名；工具信号只走 adapter 本地结构化事件（与 RequestLog 同一
 * JSON 出口）。事件固定字段，绝不包含 prompt 正文、工具参数值、工具结果正文
 * 或任何凭据；工具名默认只记 SHA-256 前 12 位（toolRefs），仅当命中
 * ADAPTER_TOOL_SIM_NAME_LOG_ALLOWLIST 白名单时才额外记明文 toolName。
 */

import type { ToolParseReason } from './parse.js';
import type { ToolRequestRejectReason } from './encode.js';

/** 事件阶段（design D8 四枚举）。 */
export type ToolSimulationPhase =
  | 'request_encoded'
  | 'calls_emitted'
  | 'parse_recovered'
  | 'request_rejected';

/** 事件结论：ok 或解析恢复七枚举或请求侧拒绝四枚举（design D7/D8）。 */
export type ToolSimulationOutcome = 'ok' | ToolParseReason | ToolRequestRejectReason;

/** 工具数量分桶（design D8）：0 / 1 / 2-4 / 5+。 */
export type ToolCountBucket = '0' | '1' | '2-4' | '5+';

/**
 * tool_simulation 结构化事件。字段集合固定（单测断言），低基数 reason 枚举，
 * 工具名仅哈希（白名单明文除外）。
 */
export interface ToolSimulationEvent {
  msg: 'tool_simulation';
  correlationId: string;
  callerId: string;
  model: string;
  phase: ToolSimulationPhase;
  outcome: ToolSimulationOutcome;
  /** 本轮声明工具数分桶；拒绝/恢复场景无有效清单时为 '0'。 */
  toolCountBucket: ToolCountBucket;
  /** 本次响应实际产出的调用数；非 calls_emitted 阶段为 0。 */
  callCount: number;
  /** 相关工具名的 SHA-256 前 12 位 hex（design D8 脱敏口径）。 */
  toolRefs: string[];
  /** 仅当工具名命中 ADAPTER_TOOL_SIM_NAME_LOG_ALLOWLIST 时出现。 */
  toolName?: string;
}

/** onToolEvent 端口：ExecuteDeps 可选字段，app 装配接到既有 deps.log.info。 */
export type ToolEventSink = (event: ToolSimulationEvent) => void;
