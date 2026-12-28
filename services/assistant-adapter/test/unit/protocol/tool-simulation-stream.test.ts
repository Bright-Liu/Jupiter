/**
 * 流式状态机单测（add-adapter-tool-simulation design D3）。
 * 切分一致性由语料测试覆盖；本文件聚焦事件形状与增量行为：
 * content 增量、block payload/raw 的围栏归属、hold 行为、flush 终判。
 */
import { describe, expect, it } from 'vitest';

import { STREAM_HOLD_LIMIT } from '../../../src/protocol/tool-simulation/grammar.js';
import { ToolCallStreamMachine } from '../../../src/protocol/tool-simulation/stream-machine.js';

const OPENER = '```jupiter-tool-call\n';
const CLOSER = '```\n';
const VALID_PAYLOAD = '{"calls":[{"name":"get_weather","arguments":{}}]}';

/** 聚合辅助：把事件序列折叠为可断言的形状。 */
function fold(events: ReturnType<ToolCallStreamMachine['push']>): {
  content: string;
  blocks: { payload: string; raw: string }[];
  unclosed: string[];
} {
  const out = { content: '', blocks: [] as { payload: string; raw: string }[], unclosed: [] as string[] };
  for (const event of events) {
    if (event.type === 'content') out.content += event.text;
    else if (event.type === 'block') out.blocks.push({ payload: event.payload, raw: event.raw });
    else out.unclosed.push(event.raw);
  }
  return out;
}

describe('ToolCallStreamMachine 事件形状', () => {
  it('合法块：payload 不含围栏行，raw 含 opener 与 closer 全文', () => {
    const machine = new ToolCallStreamMachine();
    const folded = fold([...machine.push(`前言\n${OPENER}${VALID_PAYLOAD}\n${CLOSER}后记\n`), ...machine.flush()]);
    expect(folded.unclosed).toEqual([]);
    expect(folded.blocks).toEqual([
      { payload: `${VALID_PAYLOAD}\n`, raw: `${OPENER}${VALID_PAYLOAD}\n${CLOSER}` },
    ]);
    expect(folded.content).toBe('前言\n后记\n');
  });

  it('块内普通行保留在 payload（含多行 JSON），半截标记不下发', () => {
    const machine = new ToolCallStreamMachine();
    const payload = '{\n"calls":[\n{"name":"get_weather","arguments":{}}\n]\n}\n';
    const folded = fold([...machine.push(`${OPENER}${payload}${CLOSER}`), ...machine.flush()]);
    expect(folded.blocks[0]?.payload).toBe(payload);
  });

  it('块内非闭合反引号行不结束块（``` text 形态）', () => {
    const machine = new ToolCallStreamMachine();
    const folded = fold([
      ...machine.push(`${OPENER}${VALID_PAYLOAD}\n\`\`\` not a fence\n${CLOSER}`),
      ...machine.flush(),
    ]);
    expect(folded.blocks).toHaveLength(1);
    expect(folded.blocks[0]?.payload).toContain('``` not a fence');
  });

  it('块内 4 空格缩进的闭合形态不结束块', () => {
    const machine = new ToolCallStreamMachine();
    const folded = fold([
      ...machine.push(`${OPENER}${VALID_PAYLOAD}\n    \`\`\`\n${CLOSER}`),
      ...machine.flush(),
    ]);
    expect(folded.blocks).toHaveLength(1);
    expect(folded.blocks[0]?.payload).toContain('    ```');
  });

  it('连续两个块顺序产出，之间正文正常透传', () => {
    const machine = new ToolCallStreamMachine();
    const text = `${OPENER}${VALID_PAYLOAD}\n${CLOSER}mid\n${OPENER}${VALID_PAYLOAD}\n${CLOSER}`;
    const folded = fold([...machine.push(text), ...machine.flush()]);
    expect(folded.blocks).toHaveLength(2);
    expect(folded.content).toBe('mid\n');
  });
});

describe('ToolCallStreamMachine hold 与 flush 终判', () => {
  it('起始行无换行时不提前判定（无事件），续喂换行后成块', () => {
    const machine = new ToolCallStreamMachine();
    expect(machine.push('```jupiter-tool-call')).toEqual([]);
    const events = [...machine.push(`\n${VALID_PAYLOAD}\n${CLOSER}`), ...machine.flush()];
    const folded = fold(events);
    expect(folded.blocks).toHaveLength(1);
    expect(folded.blocks[0]?.payload).toBe(`${VALID_PAYLOAD}\n`);
    expect(folded.unclosed).toEqual([]);
  });

  it('保留缓冲被后续输入否定时按原顺序作为 content 放出', () => {
    const machine = new ToolCallStreamMachine();
    expect(machine.push('```jupiter-tool')).toEqual([]);
    const folded = fold([...machine.push('-call-x\nrest'), ...machine.flush()]);
    expect(folded.content).toBe('```jupiter-tool-call-x\nrest');
  });

  it('候选行超过 STREAM_HOLD_LIMIT 按普通文本放出（安全侧失败）', () => {
    const machine = new ToolCallStreamMachine();
    const longLine = '```jupiter-tool-call' + ' '.repeat(STREAM_HOLD_LIMIT);
    const folded = fold([...machine.push(`${longLine}\nrest\n`), ...machine.flush()]);
    expect(folded.content).toBe(`${longLine}\nrest\n`);
    expect(folded.blocks).toEqual([]);
  });

  it('流末恰停在起始行：flush 产出 unclosed_block，raw 为该行原文', () => {
    const machine = new ToolCallStreamMachine();
    const folded = fold([...machine.push('text\n```jupiter-tool-call'), ...machine.flush()]);
    expect(folded.unclosed).toEqual(['```jupiter-tool-call']);
    expect(folded.content).toBe('text\n');
  });

  it('流末恰停在闭合围栏（无换行）：flush 正常收块', () => {
    const machine = new ToolCallStreamMachine();
    const folded = fold([...machine.push(`${OPENER}${VALID_PAYLOAD}\n\`\`\``), ...machine.flush()]);
    expect(folded.unclosed).toEqual([]);
    expect(folded.blocks).toHaveLength(1);
    expect(folded.blocks[0]?.payload).toBe(`${VALID_PAYLOAD}\n`);
  });

  it('未闭合块 flush：opener 与已缓冲 payload 整体按原文恢复', () => {
    const machine = new ToolCallStreamMachine();
    const folded = fold([...machine.push(`${OPENER}${VALID_PAYLOAD}`), ...machine.flush()]);
    expect(folded.unclosed).toEqual([`${OPENER}${VALID_PAYLOAD}`]);
    expect(folded.blocks).toEqual([]);
  });

  it('flush 后机器回到 normal，可继续识别新块', () => {
    const machine = new ToolCallStreamMachine();
    expect(machine.push('```jupiter-tool-call\n{"calls":[]}')).toEqual([]);
    expect(fold(machine.flush()).unclosed).toHaveLength(1);
    // 上一流末尾停在行中：续流以 \n 收尾旧行后，新块的 opener 在行首可识别。
    const folded = fold([
      ...machine.push('\n```jupiter-tool-call\n{"calls":[{"name":"get_weather","arguments":{}}]}\n```\n'),
      ...machine.flush(),
    ]);
    expect(folded.content).toBe('\n');
    expect(folded.blocks).toHaveLength(1);
  });
});

describe('ToolCallStreamMachine 行尾口径', () => {
  it('CRLF 行尾的 opener/closer 正确判定，\\r 留在 raw/payload', () => {
    const machine = new ToolCallStreamMachine();
    const folded = fold([
      ...machine.push('```jupiter-tool-call\r\n{"calls":[{"name":"get_weather","arguments":{}}]}\r\n```\r\n'),
      ...machine.flush(),
    ]);
    expect(folded.blocks).toHaveLength(1);
    expect(folded.blocks[0]?.payload).toBe('{"calls":[{"name":"get_weather","arguments":{}}]}\r\n');
  });

  it('逐字节喂入下 \\r 先于 \\n 到达仍收敛为块', () => {
    const machine = new ToolCallStreamMachine();
    const text = '```jupiter-tool-call\r\n{"calls":[]}\r\n```\r\n';
    const events = [];
    for (const ch of text) {
      events.push(...machine.push(ch));
    }
    events.push(...machine.flush());
    const folded = fold(events);
    expect(folded.unclosed).toEqual([]);
    expect(folded.blocks).toHaveLength(1);
    expect(folded.blocks[0]?.payload).toBe('{"calls":[]}\r\n');
  });

  it('孤立 \\r 不当行尾：整行不成立时按原文透传', () => {
    const machine = new ToolCallStreamMachine();
    const folded = fold([...machine.push('```jupiter-tool-call\r{"calls":[]}\r```'), ...machine.flush()]);
    expect(folded.blocks).toEqual([]);
    expect(folded.content).toBe('```jupiter-tool-call\r{"calls":[]}\r```');
  });
});
