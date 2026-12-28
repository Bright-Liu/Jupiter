/**
 * 工具调用围栏块的流式增量状态机（add-adapter-tool-simulation design D3）。
 *
 * 三态设计（本实现把「normal 扫描」与「in_block 扫描」各自的行首判定拆成
 * 同一套 hold-back 机制，状态只有两态）：
 *
 * 1. normal：扫描围栏起始行（行首至多 3 空格 + ```jupiter-tool-call + 行尾）。
 *    为处理标记被 SSE 任意切分，维护「不能立即判定」的尾部保留缓冲；确认不是
 *    标记的后缀按原顺序作为 content 放出。普通正文（含行内反引号、普通代码块）
 *    按此规则即时透传，不做整段缓冲。
 * 2. in_block：opener 之后的所有字节只累积不放出，原始 JSON、半截标记不会出现
 *    在任何下游 chunk；遇到独占一行的闭合围栏（至少三个反引号加可选空白）后
 *    产出 block 事件回到 normal（支持一块结束后继续说话或再出一块）。
 * 3. flush() 时仍在 in_block（围栏未闭合）：按 unclosed_fence 恢复，把 opener
 *    与已缓冲块文本整体作为普通 content 放出（unclosed_block 事件）。
 *
 * 机器 MUST NOT 抛异常中断 executor：公开方法内部兜底，异常时把未决缓冲按
 *   普通文本放出（安全侧失败：块只是不被识别，标记不会半截泄漏）。
 *
 * 行首判定口径：流起始与每个 \n 之后都算行首；\r\n 的 \r 属于行内容
 * （匹配时剥除），孤立 \r 不当行尾。保留缓冲有硬上限（STREAM_HOLD_LIMIT），
 * 超限按普通文本放出——只影响超长怪异行，安全侧失败。
 */

import { CLOSING_FENCE_PATTERN, FENCE_INFO_STRING, STREAM_HOLD_LIMIT } from './grammar.js';

/** 机器产出事件：content 为安全正文增量；block 为闭合块；unclosed_block 仅 flush 产出。 */
export type StreamMachineEvent =
  | { type: 'content'; text: string }
  | { type: 'block'; payload: string; raw: string }
  | { type: 'unclosed_block'; raw: string };

/**
 * 围栏起始行判定：把候选行（不含行尾换行）与模式
 * `^ {0,3}```jupiter-tool-call[ \t]*$` 逐字符对照。
 * - 'opener'：完整匹配（hasLineEnd=true 时行尾即终止符）；
 * - 'partial'：仍是可行前缀，需要更多字符才能判定（仅行未完结时可能出现）；
 * - 'diverged'：已不可能成为起始行。
 * 超过 STREAM_HOLD_LIMIT 的候选按 diverged 处理（有界缓冲）。
 */
function classifyOpenerLine(line: string, hasLineEnd: boolean): 'opener' | 'partial' | 'diverged' {
  if (line.length > STREAM_HOLD_LIMIT) return 'diverged';
  const expected = '```' + FENCE_INFO_STRING;
  let i = 0;
  // 行首至多 3 个空格。
  let spaces = 0;
  while (i < line.length && spaces < 3 && line[i] === ' ') {
    i += 1;
    spaces += 1;
  }
  // 之后必须逐字匹配 ```jupiter-tool-call。
  for (let k = 0; k < expected.length; k += 1) {
    if (i >= line.length) {
      // 行未完结且前缀仍然可行：继续等待。行已完结则前缀不足，不可能匹配。
      return hasLineEnd ? 'diverged' : 'partial';
    }
    if (line[i] !== expected[k]) return 'diverged';
    i += 1;
  }
  // info string 之后只允许空白直到行尾。
  while (i < line.length) {
    const ch = line[i];
    if (ch === ' ' || ch === '\t') {
      i += 1;
      continue;
    }
    return 'diverged';
  }
  // 行未完结时不能提前判定：即使当前前缀恰好是 opener，后续输入仍可能把该行
  // 变成 ````jupiter-tool-call-x` 一类分歧行（整段与分块喂入必须同结果）。
  if (!hasLineEnd) return 'partial';
  return 'opener';
}

/**
 * 闭合围栏行判定：`^ {0,3}`{3,}[ \t]*$`。同样区分完整匹配 / 可行前缀 / 分歧。
 * 反引号数无上限，为有界缓冲对候选行施加 STREAM_HOLD_LIMIT（超长反引号行按
 * 普通块内容处理，最终只会走向 unclosed_fence 恢复，安全侧失败）。
 */
function classifyClosingLine(line: string, hasLineEnd: boolean): 'closer' | 'partial' | 'diverged' {
  if (line.length > STREAM_HOLD_LIMIT) return 'diverged';
  let i = 0;
  let spaces = 0;
  while (i < line.length && spaces < 3 && line[i] === ' ') {
    i += 1;
    spaces += 1;
  }
  let backticks = 0;
  while (i < line.length && line[i] === '`') {
    i += 1;
    backticks += 1;
  }
  if (backticks === 0) {
    // 尚无反引号：行首空白仍可能演变成闭合行（如行首 1-3 空格）。
    return hasLineEnd ? 'diverged' : 'partial';
  }
  if (backticks < 3 && i >= line.length) {
    return hasLineEnd ? 'diverged' : 'partial';
  }
  if (backticks < 3) return 'diverged';
  while (i < line.length) {
    const ch = line[i];
    if (ch === ' ' || ch === '\t') {
      i += 1;
      continue;
    }
    return 'diverged';
  }
  // 行未完结时不提前判定闭合（与 opener 同理）：等行尾或 flush 终判。
  if (!hasLineEnd) return 'partial';
  return 'closer';
}

/**
 * 围栏起始行正则的行内形态（不含行尾换行）：用于 flush 时对保留缓冲做
 * 最终判定（流结束视为行尾）。与 classifyOpenerLine 同一口径的声明式备份，
 * 供 flush 快路径使用。
 */
const OPENER_LINE_EXACT = new RegExp(`^ {0,3}\`\`\`${FENCE_INFO_STRING}[ \\t]*$`);

/**
 * 流式状态机：纯增量转换器，不依赖 Fastify/上游类型（design D3）。
 * 输入 text 增量，输出安全 content 增量与完成的调用块。
 */
export class ToolCallStreamMachine {
  private state: 'normal' | 'in_block' = 'normal';
  /** 不能立即判定的尾部保留缓冲（normal）或闭合行候选（in_block）。 */
  private hold = '';
  /** hold 首字符是否处于行首（流起始与每个 \n 之后为行首）。 */
  private holdAtLineStart = true;
  /** in_block：已缓冲的完整块文本（含 opener 行与中间行，含换行）。 */
  private blockRaw = '';
  /** in_block：闭合围栏之前的块 payload（JSON 文本，不含围栏行）。 */
  private blockPayload = '';

  /** 喂入一段上游 text 增量，返回可安全下发的机器事件序列。 */
  push(text: string): StreamMachineEvent[] {
    const events: StreamMachineEvent[] = [];
    try {
      let pending = this.hold + text;
      this.hold = '';
      let atLineStart = this.holdAtLineStart;
      for (;;) {
        if (this.state === 'normal') {
          if (!atLineStart) {
            // 行中：只有 \n 能制造下一个行首。整段无 \n 时全部安全放出。
            const nl = pending.indexOf('\n');
            if (nl >= 0) {
              events.push({ type: 'content', text: pending.slice(0, nl + 1) });
              pending = pending.slice(nl + 1);
              atLineStart = true;
              continue;
            }
            if (pending.length > 0) events.push({ type: 'content', text: pending });
            pending = '';
            atLineStart = false;
            break;
          }
          // 行首：对候选行做起始围栏判定。
          const nl = pending.indexOf('\n');
          const hasLineEnd = nl >= 0;
          let line = hasLineEnd ? pending.slice(0, nl) : pending;
          // \r\n 的 \r 属于行内容，判定前剥除；行未完结时末尾 \r 可能是 \r\n
          // 的前半，同样剥除后再判（字节仍留在 pending/hold，原文不受影响）。
          if (line.endsWith('\r')) line = line.slice(0, -1);
          const verdict = classifyOpenerLine(line, hasLineEnd);
          if (verdict === 'opener') {
            // 消费起始行（含行尾）：进入块内累积。行尾没有 \n 的 opener 只能
            // 出现在 flush（流结束视作行尾），push 阶段 hasLineEnd 恒真。
            const consumed = nl + 1;
            this.state = 'in_block';
            this.blockRaw = pending.slice(0, consumed);
            this.blockPayload = '';
            pending = pending.slice(consumed);
            atLineStart = true;
            continue;
          }
          if (verdict === 'partial') {
            // 行未完结且仍可能成为起始行：留待更多输入。
            this.hold = pending;
            this.holdAtLineStart = true;
            pending = '';
            break;
          }
          // diverged：该行不是起始行；放出至行尾（含），下一行重新判定。
          if (hasLineEnd) {
            events.push({ type: 'content', text: pending.slice(0, nl + 1) });
            pending = pending.slice(nl + 1);
            atLineStart = true;
            continue;
          }
          if (pending.length > 0) events.push({ type: 'content', text: pending });
          pending = '';
          atLineStart = false;
          break;
        }

        // in_block：块内字节只累积；只在行首判定闭合围栏。
        if (!atLineStart) {
          const nl = pending.indexOf('\n');
          if (nl >= 0) {
            this.blockRaw += pending.slice(0, nl + 1);
            this.blockPayload += pending.slice(0, nl + 1);
            pending = pending.slice(nl + 1);
            atLineStart = true;
            continue;
          }
          this.blockRaw += pending;
          this.blockPayload += pending;
          pending = '';
          break;
        }
        const nl = pending.indexOf('\n');
        const hasLineEnd = nl >= 0;
        let line = hasLineEnd ? pending.slice(0, nl) : pending;
        // 同上：判定前剥除行尾 \r，分块喂入下 \r 先于 \n 到达也能正确收敛。
        if (line.endsWith('\r')) line = line.slice(0, -1);
        const verdict = classifyClosingLine(line, hasLineEnd);
        if (verdict === 'closer') {
          // 闭合围栏行（含行尾）归入 raw 但不归入 payload；块完成出事件。
          const consumed = nl + 1;
          this.blockRaw += pending.slice(0, consumed);
          events.push({ type: 'block', payload: this.blockPayload, raw: this.blockRaw });
          this.state = 'normal';
          this.blockRaw = '';
          this.blockPayload = '';
          pending = pending.slice(consumed);
          atLineStart = true;
          continue;
        }
        if (verdict === 'partial') {
          this.hold = pending;
          this.holdAtLineStart = true;
          pending = '';
          break;
        }
        // diverged：整行属于块内容。
        if (hasLineEnd) {
          this.blockRaw += pending.slice(0, nl + 1);
          this.blockPayload += pending.slice(0, nl + 1);
          pending = pending.slice(nl + 1);
          atLineStart = true;
          continue;
        }
        this.blockRaw += pending;
        this.blockPayload += pending;
        pending = '';
        break;
      }
      // partial 分支都发生在行首（atLineStart=true），这里统一收口行首标记。
      this.holdAtLineStart = atLineStart;
    } catch {
      // design D3：内部异常兜底——未决缓冲按普通文本放出，块状态清空。
      // 不会把半截标记伪装成 block，也不会抛出中断 executor。
      if (this.state === 'in_block') {
        events.push({ type: 'unclosed_block', raw: this.blockRaw + this.hold });
        this.blockRaw = '';
        this.blockPayload = '';
      } else if (this.hold.length > 0) {
        events.push({ type: 'content', text: this.hold });
      }
      this.hold = '';
      this.state = 'normal';
      this.holdAtLineStart = false;
    }
    return events;
  }

  /**
   * 流结束收尾：normal 态对保留缓冲做最终判定（流结束视作行尾，opener 可以
   * 不带换行）；in_block 态按 unclosed_fence 恢复，整体原文作为 content 放出。
   */
  flush(): StreamMachineEvent[] {
    const events: StreamMachineEvent[] = [];
    if (this.state === 'in_block') {
      const held = this.hold;
      this.hold = '';
      // 流结束视作行尾：保留缓冲恰好是闭合围栏（含流末无换行的最后一行）时
      // 正常收块，其余一律按 unclosed_fence 恢复为原文。
      let heldLine = held;
      if (heldLine.endsWith('\r')) heldLine = heldLine.slice(0, -1);
      if (held.length > 0 && classifyClosingLine(heldLine, true) === 'closer') {
        events.push({ type: 'block', payload: this.blockPayload, raw: this.blockRaw + held });
      } else {
        events.push({ type: 'unclosed_block', raw: this.blockRaw + held });
      }
      this.blockRaw = '';
      this.blockPayload = '';
      this.state = 'normal';
      this.holdAtLineStart = false;
      return events;
    }
    const held = this.hold;
    this.hold = '';
    if (held.length === 0) return events;
    try {
      let line = held;
      if (line.endsWith('\r')) line = line.slice(0, -1);
      const verdict = classifyOpenerLine(line, true);
      if (verdict === 'opener' && OPENER_LINE_EXACT.test(line)) {
        // 流恰好结束在起始行上：无 payload 的未闭合块，按 unclosed 恢复。
        events.push({ type: 'unclosed_block', raw: held });
        return events;
      }
      events.push({ type: 'content', text: held });
    } catch {
      events.push({ type: 'content', text: held });
    }
    return events;
  }
}
