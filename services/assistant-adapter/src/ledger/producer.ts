/**
 * 通道一台账生产端接线（complete-ledger-pipeline tasks 2.4 / design.md D1、D5、D6）。
 *
 * 职责：把 executor 的 onLedger 端口（Task 8 草稿）接到 contracts 组装的
 * channel1 事件与 LedgerEventWriter HTTP 上报，同时保留一行脱敏关联日志
 * （原 onLedger 行为）。可靠性边界：
 * - 台账故障不得中断模型流（seat-ledger spec「写入可靠性」）：sink.append
 *   fire-and-forget，异步失败在回调内 catch 并输出脱敏 warn（指标接线归 2.6），
 *   绝不逃逸进 executor；
 * - 组装失败的 schema parse 同样吞掉进死信 warn（executor 外层 try/catch 仍在，
 *   双保险）；
 * - LEDGER_URL 缺省或 LEDGER_ENABLED=false 时 writer 为空实现，构造期不抛错、
 *   不触网（tasks 2.3 降级路径），onLedger 退化为纯关联日志。
 *
 * writer 注入点（测试用假件）：createLedgerProducer 第三参缺省时构造真实
 * LedgerEventWriter（onError/onDeadLetter/onDropped 全部走脱敏单行 JSON）。
 */

import { LedgerEventWriter, type WriterCounters } from '@jupiter/ledger-client';

import type { AdapterConfig } from '../config.js';
import type { AttemptLedgerEvent } from '../executor/assist-executor.js';
import type { RequestLog } from '../server/observability.js';
import { redactText } from '../redact.js';
import { buildChannel1Event } from './attempt-event.js';
import type { LedgerSink } from './sink.js';

/** producer 对 writer 依赖的最小面（LedgerEventWriter 满足，测试可注入假件）。 */
export interface LedgerWriterLike {
  appendEnd(event: unknown): boolean;
  close(): Promise<void>;
  /** writer 计数快照与队列深度（tasks 2.6 指标面）；假件用最简计数实现即可。 */
  getCounters(): WriterCounters;
  readonly pending: number;
}

/** 通道一台账生产端：executor.onLedger 接线点 + 优雅关停入口。 */
export interface LedgerProducer {
  onLedger: (event: AttemptLedgerEvent) => void;
  /** shutdownAdapter 的 ledger.close 步骤调用（writer.close 内部有界排空）。 */
  close: () => Promise<void>;
  /** 实际使用的 writer（tasks 2.6 指标接线取计数快照源）。 */
  readonly writer: LedgerWriterLike;
}

/** 单行 JSON warn（与入口日志同形态；错误摘要过 redactText）。 */
function warn(obj: object, msg: string): void {
  console.warn(JSON.stringify({ msg, ...obj }));
}

/**
 * 组装通道一台账生产端。writer 缺省时按 config 构造 LedgerEventWriter：
 * enabled=false 或 LEDGER_URL 缺省都是空实现（不抛错、不触网）。
 */
export function createLedgerProducer(
  config: AdapterConfig,
  log: RequestLog,
  injected?: { writer?: LedgerWriterLike }
): LedgerProducer {
  const writer: LedgerWriterLike =
    injected?.writer ??
    new LedgerEventWriter({
      endpoint: config.ledgerUrl ?? undefined,
      token: config.ledgerWriterToken ?? undefined,
      enabled: config.ledgerEnabled,
      // 发送失败/退避耗尽：脱敏 warn（错误消息不含令牌与事件内容）
      onError: (error) => {
        warn(
          { error: redactText(error instanceof Error ? error.message : String(error)) },
          'ledger writer error'
        );
      },
      // 坏记录死信：只有 kind 与字段路径（payload 绝不整体入日志，D4 纪律）
      onDeadLetter: (info) => {
        warn({ kind: info.kind, field_paths: info.field_paths }, 'ledger dead letter');
      },
      // 队列溢出/重试预算耗尽被牺牲的事件
      onDropped: (kind) => {
        warn({ kind }, 'ledger event dropped');
      },
    });

  // LedgerSink 适配面（spec Task 9 的端口形态）：writer.appendEnd 内部再做一次
  // contracts 全字段校验，坏记录走死信出口；append 同步返回、永不抛错。
  const sink: LedgerSink = {
    append: async (event) => {
      writer.appendEnd(event);
    },
  };

  const onLedger = (draft: AttemptLedgerEvent): void => {
    // 时间补齐（tasks 2.4）：执行编排只给 totalMs；finishedAt 取当下、receivedAt
    // 按 finishedAt-totalMs 回推。误差≤一次尝试时长，窗口归属语义可接受。
    const finishedAt = new Date();
    const receivedAt = new Date(finishedAt.getTime() - draft.totalMs);
    try {
      const event = buildChannel1Event({
        callerId: draft.callerId,
        correlationId: draft.correlationId,
        model: draft.model,
        draft,
        receivedAt,
        finishedAt,
      });
      // fire-and-forget：异步失败在回调内 catch，不逃逸进 executor。
      void sink.append(event).catch((error: unknown) => {
        warn(
          {
            attempt_id: event.correlation.attempt_id,
            error: redactText(error instanceof Error ? error.message : String(error)),
          },
          'ledger append failed'
        );
      });
      // 保留一行脱敏关联日志（原 onLedger 行为）：结构化字段，无提示词与凭证。
      // malformed_count：SSE 解析层安静跳过的畸形事件数（此前是死计数，2026-12-29
      // 评审修复接进本行）；>0 时附一行 warning，畸形上游事件不再静默。
      log.info(
        {
          caller_id: draft.callerId,
          correlation_id: draft.correlationId,
          attempt_id: draft.attemptId,
          model: draft.model,
          status: draft.status,
          error_class: draft.errorClass,
          attempt_no: draft.attemptNo,
          malformed_count: draft.malformedCount,
        },
        'attempt finished'
      );
      if (draft.malformedCount > 0) {
        warn(
          { attempt_id: draft.attemptId, malformed_count: draft.malformedCount },
          'upstream sse malformed events skipped'
        );
      }
    } catch {
      // 组装面 schema 漂移（contracts 正本演进未同步组装）：吞掉进死信 warn，
      // 不中断模型流；executor 外层 try/catch 仍在（双保险）。
      warn({ attempt_id: draft.attemptId }, 'ledger event build failed');
    }
  };

  return {
    onLedger,
    close: () => writer.close(),
    writer,
  };
}
