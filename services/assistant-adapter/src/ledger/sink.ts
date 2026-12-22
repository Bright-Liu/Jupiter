/**
 * 台账落地端口与实现（assistant-adapter Task 9）。
 *
 * 来源（task-9-brief.md）：
 * - LedgerSink 是台账事件的落地端口：执行编排每次尝试结束产出草稿，
 *   buildChannel1Event 组装后交给 sink 落地；
 * - InMemoryLedgerSink 供测试与本地排查，事件累积在 events 数组；
 * - LoggingLedgerSink 把每条事件序列化成单行 JSON 写入注入的写出函数，
 *   便于行式日志采集；注入接口而非绑死 console，测试用内存数组承接。
 *
 * 纪律：事件结构由 channel1LedgerEventSchema（strict）把关，本身不含
 * 提示词正文与凭证字段；sink 只做序列化落地，不做任何字段增删。
 */

import type { Channel1LedgerEvent } from '@jupiter/contracts';

/** 台账落地端口：每条事件调用一次 append。 */
export interface LedgerSink {
  append(event: Channel1LedgerEvent): Promise<void>;
}

/** 单行写出函数（注入点）。 */
export type LogWrite = (line: string) => void;

/** 内存台账：事件按写入顺序累积，测试断言与本地排查用。 */
export class InMemoryLedgerSink implements LedgerSink {
  readonly events: Channel1LedgerEvent[] = [];

  async append(event: Channel1LedgerEvent): Promise<void> {
    this.events.push(event);
  }
}

/** 日志台账：每事件一行 JSON 写入注入的写出函数。 */
export class LoggingLedgerSink implements LedgerSink {
  private readonly write: LogWrite;

  constructor(options: { write: LogWrite }) {
    this.write = options.write;
  }

  async append(event: Channel1LedgerEvent): Promise<void> {
    // 单行 JSON：事件字段不含提示词与凭证（schema strict 拒绝禁存键），
    // 原样序列化即可，替换或增删字段都会破坏契约。
    this.write(JSON.stringify(event));
  }
}
