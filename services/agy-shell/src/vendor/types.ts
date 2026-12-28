// Vendor 来源：dsh-agy-native @ a93fb2b，经 pocs/03-agy-shell 迁入本服务。
// 本 change（harden-agy-runtime）内的修改清单：
// - 2026-12-28（#22）：ResolvedAgyAcpConfig 新增可选字段 toolPendingTtlMs（挂起工具回合
//   独立 TTL，毫秒），由 shell-config 从 AGY_SHELL_TOOL_PENDING_TTL_MS 填充、worker-pool
//   SessionRuntime 消费；其余逻辑保持 POC 原样。
import type { ReasoningEffortId } from '@deepseek-ai/dsh-llm';

/** Recognized reasoning effort levels in ascending order of compute effort. */
export const EFFORT_ORDER = ['minimal', 'low', 'medium', 'high', 'extra', 'xhigh', 'max'] as const;
export type AgyEffortSlug = (typeof EFFORT_ORDER)[number];

/** Raw model entry advertised by `agy acp` in `session/new`. */
export interface AcpAvailableModel {
  modelId: string;
  name: string;
  description?: string;
}

/** Subscription tier metadata returned in `session/new._meta.antigravity.tier`. */
export interface AcpSubscriptionTier {
  id?: string;
  name?: string;
  upgradeUri?: string;
}

/** Grouped model family route exposed to DSH selectors and `resolveModel()`. */
export interface CatalogModelEntry {
  /** Base family ID exposed in DSH (e.g. `gemini-4-carbon`) or standalone ID. */
  id: string;
  /** Clean display name without effort suffix (e.g. `Gemini 4 Carbon`). */
  name: string;
  /** Description shown in model selectors. */
  description?: string;
  /** Map from effort slug (`low` | `medium` | `high` | `xhigh`) to raw `agy` modelId. */
  effortToRawModelId: ReadonlyMap<AgyEffortSlug, string>;
  /** Default effort slug when `effortToRawModelId` is non-empty. */
  defaultEffort?: AgyEffortSlug;
  /** Standalone raw modelId when the model has no effort variants. */
  standaloneRawModelId?: string;
  /** Context window in tokens. */
  contextWindow: number;
}

/** Snapshot of discovered models and account tier from `agy acp`. */
export interface CatalogSnapshot {
  updatedAt: number;
  tier?: AcpSubscriptionTier;
  rawModels: readonly AcpAvailableModel[];
  entries: readonly CatalogModelEntry[];
}

/** Content part accepted by ACP `session/prompt`. */
export type AcpPromptPart =
  | {
      type: 'text';
      text: string;
    }
  | {
      type: 'image';
      data: string;
      mimeType: string;
    };

/** Usage counters returned by ACP `session/prompt`. */
export interface AcpPromptUsage {
  inputTokens?: number;
  outputTokens?: number;
  cachedReadTokens?: number;
  cachedWriteTokens?: number;
  thoughtTokens?: number;
  totalTokens?: number;
}

/** Final response of ACP `session/prompt`. */
export interface AcpPromptResponse {
  stopReason?: string;
  usage?: AcpPromptUsage;
}

/** Content item returned inside an MCP `tools/call` response. */
export type McpToolResultContentItem =
  | {
      type: 'text';
      text: string;
    }
  | {
      type: 'image';
      data: string;
      mimeType: string;
    };

/** Payload accepted when settling a pending MCP `tools/call` invocation. */
export interface McpToolCallResolution {
  content?: readonly McpToolResultContentItem[];
  text?: string;
  isError?: boolean;
}

/** Suspended MCP `tools/call` invocation awaiting DSH execution. */
export interface PendingMcpToolCall {
  /** Stable DSH tool call ID correlated across assistant and tool messages. */
  toolCallId: string;
  /** Unprefixed DSH tool name (exact match in `options.tools`). */
  toolName: string;
  /** Sanitized JSON string of tool arguments. */
  argumentsJson: string;
  /** Timestamp when the MCP bridge received this invocation. */
  receivedAt: number;
  /** Resolve the suspended HTTP MCP call back to `agy`. */
  resolve: (result: McpToolCallResolution) => void;
  /** Reject/abort the suspended HTTP MCP call when cancelled or torn down. */
  cancel: (reason?: string) => void;
}

/** Adapter-private state persisted inside DSH's `ReplayEnvelope.response`. */
export interface AgyReplayMetadata {
  version: 1;
  dshSessionId?: string;
  acpSessionId: string;
  rawModelId: string;
  syncedMessageCount: number;
  lastAnchorId?: string;
  toolsFingerprint: string;
  historyPrefixDigest?: string;
  cachedPromptBaseline?: number;
  baselineUpdatedAt?: number;
}

/** Resolved runtime configuration for `AgyAcpAdapter`. */
export interface ResolvedAgyAcpConfig {
  providerId: string;
  providerName: string;
  agyPath?: string;
  workingDirectory?: string;
  /** @deprecated Session concurrency is no longer capped by the adapter. */
  poolSize?: number;
  idleTtlMs: number;
  batchWindowMs: number;
  startupTimeoutMs: number;
  requestTimeoutMs: number;
  maxToolOutputBytes: number;
  maxContextWindow: number;
  resumeSessions: boolean;
  cacheDir?: string;
  /**
   * Extra CLI args prepended when spawning `agy acp` (Jupiter addition, 2026-12-22):
   * identity-directory isolation (`--gemini-dir` / `--app-data-dir`), composed in
   * `AgyWorkerPool` before the `--process-per-session` probe.
   */
  extraAgyArgs?: readonly string[];
  /**
   * Pending-tool-turn TTL in ms (Jupiter addition, harden-agy-runtime #22): after a tool
   * batch is dispatched to the caller, a continuation must arrive within this budget or the
   * suspended MCP calls plus the in-flight ACP prompt are force-cancelled. Positive number;
   * there is no "0 disables" semantics (an unbounded pending state is the defect this
   * prevents — pass a huge value to effectively disable).
   */
  toolPendingTtlMs?: number;
}

/** Diagnostic report produced by `runDoctor()`. */
export interface AgyDoctorReport {
  ok: boolean;
  agyPath?: string;
  agyVersion?: string;
  stateDir: string;
  stateDirWritable: boolean;
  protocolVersion?: number;
  capabilities?: {
    image: boolean;
    loadSession: boolean;
    systemPromptAppend: boolean;
  };
  tier?: AcpSubscriptionTier;
  rawModelCount: number;
  familyModels: Array<{
    id: string;
    name: string;
    efforts: ReasoningEffortId[];
    defaultEffort?: ReasoningEffortId;
  }>;
  error?: string;
}
