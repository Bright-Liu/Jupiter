/**
 * 在途回合登记（tasks.md 1.3 / Task 3）：roundId → AbortController 的进程内注册表。
 *
 * server 在回合开始时 register，任一终止路径（完成 / 断开 / 取消 / 超时 / 上游错误）
 * 统一走 finish；`POST /internal/rounds/:roundId/cancel` 经 get 取回在途回合并触发 abort。
 * roundId 取 attempt-id 请求头（`att_<uuid>`），未携带时服务端生成同形态值。
 */
import type { NormalizedUsage } from './usage.js';

/** 回合终止原因。completed 之外的取值对应 Task 3 简报 b–e 四个场景。 */
export type RoundEndReason =
  | 'completed'
  | 'client_disconnected'
  | 'cancelled'
  | 'timeout'
  | 'upstream_error';

/**
 * 回合结束事件。字段清单按 Task 3 简报 a) 钉死（kind/correlationId/attemptId/reason/totalMs）；
 * Task 6 台账 sink 扩展 usage 字段时不改这五个核心字段。
 * Task 5：usage 为台账归一口径（成功回合才有；缺用量时带 status:'missing' 与原因）。
 */
export interface RoundEndEvent {
  kind: 'end';
  correlationId: string;
  attemptId: string;
  reason: RoundEndReason;
  totalMs: number;
  /** 台账归一用量（Task 5）：回合成功路径填充；错误/取消/超时路径无用量，字段缺席。 */
  usage?: NormalizedUsage;
}

/** 回合事件监听器：server.roundEvents 数组的元素形态（Task 6 接 LedgerSink）。 */
export type RoundEventListener = (event: RoundEndEvent) => void;

/** 已登记的在途回合。abort 由 server 持有，registry 只做存取。 */
export interface RegisteredRound {
  roundId: string;
  correlationId: string;
  attemptId: string;
  abort: AbortController;
  /** 回合开始时刻（Date.now()），totalMs 的基准。 */
  startedAt: number;
  /** 终止原因。cancel/timeout/disconnect 路径在 abort 前写入；finish 时只读一次。 */
  reason?: RoundEndReason;
}

export interface RegisterRoundInput {
  roundId: string;
  correlationId: string;
  attemptId: string;
  abort: AbortController;
}

/**
 * 进程内在途回合注册表；同 roundId 重复 register 拒绝（返回 null，调用方回 409），
 * finish 幂等。review-fix 2：旧「重复 register 覆盖」会让先结算者删掉后者的登记——
 * cancel 打不中、台账悬挂 start；seat-agent 对重复同 attempt_id 派发在路由层先行 409，
 * 本层是最后防线。
 */
export class RoundRegistry {
  readonly #rounds = new Map<string, RegisteredRound>();

  /** 登记；同 roundId 已有在途回合时返回 null（不覆盖既有登记）。 */
  register(round: RegisterRoundInput): RegisteredRound | null {
    if (this.#rounds.has(round.roundId)) return null;
    const entry: RegisteredRound = { ...round, startedAt: Date.now() };
    this.#rounds.set(round.roundId, entry);
    return entry;
  }

  /** 回合终止：移除登记；返回是否真的移除了一个在途回合（幂等去重用）。 */
  finish(roundId: string): boolean {
    return this.#rounds.delete(roundId);
  }

  get(roundId: string): RegisteredRound | undefined {
    return this.#rounds.get(roundId);
  }

  /** 当前在途回合快照（观测面 /healthz 等消费）。 */
  snapshot(): { roundId: string }[] {
    return [...this.#rounds.keys()].map((roundId) => ({ roundId }));
  }
}
