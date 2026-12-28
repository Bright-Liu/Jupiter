/**
 * 工具模拟离线确定性语料测试（add-adapter-tool-simulation 任务 0.3/0.4）。
 *
 * 语料 test/fixtures/tool-probe/cases.json 与真实探针（scripts/tool-probe）共用：
 * - 分类断言：每条用例跑 parseCompleteText，按 expect.kind 断言
 *   calls / recovered（reason 七枚举）/ passthrough 三类结果；
 * - 一致性断言（任务 0.3 的验收前提）：同一输入整段喂入与逐字符、多粒度、
 *   伪随机切分喂入同一台状态机，聚合结果（content/块 payload/unclosed 原文）
 *   必须完全一致——全文解析路径就是整段喂入，这条保证流式与全文同结果。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import type { ToolParseReason } from '../../../src/protocol/tool-simulation/parse.js';
import { parseCompleteText, validateToolCallPayload } from '../../../src/protocol/tool-simulation/parse.js';
import { ToolCallStreamMachine, type StreamMachineEvent } from '../../../src/protocol/tool-simulation/stream-machine.js';

interface CorpusCase {
  id: string;
  category: string;
  declaredTools?: string[];
  upstreamText: string;
  /** 载荷扩容：把 upstreamText 里的 "XXXX" 替换为 N 个 X（oversized_call 用）。 */
  padBytes?: number;
  /** 载荷扩容：把块内单个调用重复 N 次（too_many_calls 用）。 */
  repeatCalls?: number;
  expect: {
    kind: 'calls' | 'recovered' | 'passthrough';
    content?: string | null;
    reason?: ToolParseReason | null;
    toolName?: string;
    calls?: { name: string; arguments: Record<string, unknown> }[] | string;
    recoveries?: { reason: ToolParseReason }[];
  };
}

interface CorpusFile {
  version: string;
  defaultDeclaredTools: string[];
  cases: CorpusCase[];
}

const corpusPath = fileURLToPath(new URL('../../fixtures/tool-probe/cases.json', import.meta.url));
const corpus = JSON.parse(readFileSync(corpusPath, 'utf8')) as CorpusFile;

/** 载荷扩容：oversized/too_many 用例在加载期改写 upstreamText，其余原样。 */
function materializeText(testCase: CorpusCase): string {
  let text = testCase.upstreamText;
  if (testCase.padBytes !== undefined) {
    text = text.replace('XXXX', 'X'.repeat(testCase.padBytes));
  }
  if (testCase.repeatCalls !== undefined) {
    const single = '{"name":"get_weather","arguments":{}}';
    text = text.replace(single, Array.from({ length: testCase.repeatCalls }, () => single).join(','));
  }
  return text;
}

/** declaredTools 为 null 的用例（C10 未知工具）用单工具清单，其余用缺省三工具。 */
function declaredNames(testCase: CorpusCase): ReadonlySet<string> {
  return new Set(testCase.declaredTools ?? corpus.defaultDeclaredTools);
}

/**
 * 整段喂入 + flush 的独立复算：按 parseCompleteText 同款逐事件语义聚合
 * （成功块只记调用、失败块与 unclosed 原文并回 content），用于交叉验证。
 */
interface Replay {
  content: string;
  calls: { name: string; arguments: Record<string, unknown> }[];
  recoveries: ToolParseReason[];
}

function replayWhole(text: string, names: ReadonlySet<string>): Replay {
  const machine = new ToolCallStreamMachine();
  const events = [...machine.push(text), ...machine.flush()];
  const result: Replay = { content: '', calls: [], recoveries: [] };
  for (const event of events) {
    if (event.type === 'content') {
      result.content += event.text;
      continue;
    }
    if (event.type === 'unclosed_block') {
      result.content += event.raw;
      result.recoveries.push('unclosed_fence');
      continue;
    }
    const validated = validateToolCallPayload(event.payload, names);
    if (validated.ok) {
      result.calls.push(...validated.calls.map((call) => ({ name: call.name, arguments: call.arguments })));
      continue;
    }
    result.content += event.raw;
    result.recoveries.push(validated.reason);
  }
  return result;
}

/** 固定粒度切分喂入。 */
function runSplit(text: string, size: number, names: ReadonlySet<string>): Replay {
  const machine = new ToolCallStreamMachine();
  const events: StreamMachineEvent[] = [];
  for (let index = 0; index < text.length; index += size) {
    events.push(...machine.push(text.slice(index, index + size)));
  }
  events.push(...machine.flush());
  return replayEvents(events, names);
}

/** 伪随机切分喂入（LCG 确定性种子，覆盖任意边界）。 */
function runRandomSplit(text: string, seed: number, names: ReadonlySet<string>): Replay {
  const machine = new ToolCallStreamMachine();
  const events: StreamMachineEvent[] = [];
  let state = seed % 2147483647;
  if (state <= 0) state += 2147483646;
  let index = 0;
  while (index < text.length) {
    state = (state * 48271) % 2147483647;
    const size = 1 + (state % 9);
    events.push(...machine.push(text.slice(index, index + size)));
    index += size;
  }
  events.push(...machine.flush());
  return replayEvents(events, names);
}

/** 逐事件聚合（parseCompleteText 同款语义）；对比两侧必须完全一致。 */
function replayEvents(events: StreamMachineEvent[], names: ReadonlySet<string>): Replay {
  const result: Replay = { content: '', calls: [], recoveries: [] };
  for (const event of events) {
    if (event.type === 'content') {
      result.content += event.text;
      continue;
    }
    if (event.type === 'unclosed_block') {
      result.content += event.raw;
      result.recoveries.push('unclosed_fence');
      continue;
    }
    const validated = validateToolCallPayload(event.payload, names);
    if (validated.ok) {
      result.calls.push(...validated.calls.map((call) => ({ name: call.name, arguments: call.arguments })));
      continue;
    }
    result.content += event.raw;
    result.recoveries.push(validated.reason);
  }
  return result;
}

/** 分类断言：calls / recovered / passthrough 三类逐一核对。 */
function expectClassification(testCase: CorpusCase, text: string): void {
  const result = parseCompleteText(text, declaredNames(testCase));
  const expect_ = testCase.expect;
  if (expect_.kind === 'passthrough') {
    expect(result.calls, testCase.id).toEqual([]);
    expect(result.recoveries, testCase.id).toEqual([]);
    expect(result.content, testCase.id).toBe(text);
    return;
  }
  if (expect_.kind === 'recovered') {
    expect(result.calls, testCase.id).toEqual([]);
    expect(result.recoveries.map((entry) => entry.reason), testCase.id).toEqual([expect_.reason]);
    const expectedContent = expect_.content === null ? text : expect_.content;
    expect(result.content, testCase.id).toBe(expectedContent);
    return;
  }
  // kind === 'calls'
  if (typeof expect_.calls === 'string') {
    // "x16 ..." 标记：16 个同名调用、参数为空对象（A10 上限内恰 16 个）。
    expect(result.calls, testCase.id).toHaveLength(16);
    for (const call of result.calls) {
      expect(call.name, testCase.id).toBe('get_weather');
      expect(call.arguments, testCase.id).toEqual({});
    }
  } else {
    expect(result.calls.map((call) => ({ name: call.name, arguments: call.arguments })), testCase.id)
      .toEqual(expect_.calls);
  }
  const expectedRecoveries = expect_.recoveries ?? [];
  expect(result.recoveries.map((entry) => entry.reason), testCase.id).toEqual(
    expectedRecoveries.map((entry) => entry.reason),
  );
  const expectedContent = expect_.content === null ? text : expect_.content;
  expect(result.content, testCase.id).toBe(expectedContent);
}

describe('工具模拟离线语料：分类断言', () => {
  for (const testCase of corpus.cases) {
    it(`${testCase.id}（${testCase.category}）`, () => {
      const text = materializeText(testCase);
      expectClassification(testCase, text);
    });
  }

  it('语料规模不少于 40 条（任务 0.4 判据）', () => {
    expect(corpus.cases.length).toBeGreaterThanOrEqual(40);
  });

  it('语料 id 唯一且覆盖四类场景', () => {
    const ids = new Set(corpus.cases.map((entry) => entry.id));
    expect(ids.size).toBe(corpus.cases.length);
    const categories = new Set(corpus.cases.map((entry) => entry.category));
    for (const category of ['normal', 'fence-edge', 'malformed', 'unclosed', 'injection-flavor']) {
      expect(categories.has(category), `缺类别 ${category}`).toBe(true);
    }
  });

  it('语料版本标记与 grammar 常量一致', async () => {
    const { TOOL_SIM_VERSION } = await import('../../../src/protocol/tool-simulation/grammar.js');
    expect(corpus.version).toBe(TOOL_SIM_VERSION);
  });
});

describe('工具模拟离线语料：整段与切分喂入一致性', () => {
  const SPLIT_SIZES = [1, 2, 3, 5, 7, 11, 13] as const;
  for (const testCase of corpus.cases) {
    it(`${testCase.id}：逐字符/多粒度/伪随机切分与整段同结果`, () => {
      const text = materializeText(testCase);
      const names = declaredNames(testCase);
      const baseline = replayWhole(text, names);
      for (const size of SPLIT_SIZES) {
        expect(runSplit(text, size, names), `${testCase.id} split=${size}`).toEqual(baseline);
      }
      for (const seed of [1, 42, 97]) {
        expect(runRandomSplit(text, seed + testCase.id.length, names), `${testCase.id} seed=${seed}`).toEqual(baseline);
      }
    });
  }

  it('整段喂入独立复算与 parseCompleteText 全同', () => {
    for (const testCase of corpus.cases) {
      const text = materializeText(testCase);
      const replayed = replayWhole(text, declaredNames(testCase));
      const parsed = parseCompleteText(text, declaredNames(testCase));
      expect(replayed.content, testCase.id).toBe(parsed.content);
      expect(replayed.calls, testCase.id).toEqual(
        parsed.calls.map((call) => ({ name: call.name, arguments: call.arguments })),
      );
      expect(replayed.recoveries, testCase.id).toEqual(parsed.recoveries.map((entry) => entry.reason));
    }
  });
});
