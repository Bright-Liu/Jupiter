/**
 * 请求侧编码单元测试（add-adapter-tool-simulation design D2/D6/D8）。
 * 协议段模板文本用文件快照固定（任务 0.2），修订模板须递增协议版本标记。
 */
import { describe, expect, it } from 'vitest';

import {
  buildToolProtocolSegment,
  resolveToolChoice,
  toolCountBucket,
  TOOL_PROTOCOL_BEGIN,
  TOOL_PROTOCOL_END,
  validateToolDeclarations,
  type ToolDeclarationLimits,
} from '../../../src/protocol/tool-simulation/encode.js';
import { FENCE_INFO_STRING, TOOL_SIM_VERSION } from '../../../src/protocol/tool-simulation/grammar.js';

const LIMITS: ToolDeclarationLimits = { maxTools: 8, maxSchemaBytes: 1024 };

/** 合法声明：两个工具。 */
function validTools(): unknown {
  return [
    { type: 'function', function: { name: 'get_weather', description: 'Query weather', parameters: { type: 'object', properties: { city: { type: 'string' } } } } },
    { function: { name: 'read_file' } },
  ];
}

describe('validateToolDeclarations 规范化', () => {
  it('type 缺省视为 function；parameters 缺省归一为 {type:"object"}', () => {
    const normalized = validateToolDeclarations(validTools(), LIMITS);
    expect(normalized).toHaveLength(2);
    expect(normalized[0]).toMatchObject({ name: 'get_weather', description: 'Query weather' });
    expect(normalized[1]).toEqual({ name: 'read_file', parameters: { type: 'object' } });
  });

  it('快照：压缩 JSON 只保留 name/description/parameters 三字段', () => {
    const normalized = validateToolDeclarations(validTools(), LIMITS);
    expect(JSON.stringify(normalized)).toBe(
      '[{"name":"get_weather","description":"Query weather","parameters":{"type":"object","properties":{"city":{"type":"string"}}}},{"name":"read_file","parameters":{"type":"object"}}]',
    );
  });
});

describe('validateToolDeclarations 拒绝清单', () => {
  /** 断言抛 invalid_request 且 toolReason 正确。 */
  function expectReject(tools: unknown, reason: 'invalid_tool_schema' | 'schema_too_large'): Error {
    try {
      validateToolDeclarations(tools, LIMITS);
    } catch (err) {
      expect(err).toBeInstanceOf(Error);
      const adapterErr = err as Error & { toolReason?: string; kind?: string };
      expect(adapterErr.kind).toBe('invalid_request');
      expect(adapterErr.toolReason).toBe(reason);
      return adapterErr;
    }
    throw new Error('预期抛出 AdapterError，但未抛出');
  }

  it('tools 非数组或空数组', () => {
    expectReject(null, 'invalid_tool_schema');
    expectReject({}, 'invalid_tool_schema');
    expectReject([], 'invalid_tool_schema');
  });

  it('超过 maxTools', () => {
    const tooMany = Array.from({ length: LIMITS.maxTools + 1 }, () => ({ function: { name: 't' } }));
    expect(tooMany.length).toBe(LIMITS.maxTools + 1);
    const err = expectReject(tooMany, 'invalid_tool_schema');
    expect(err.message).toContain(`limit ${LIMITS.maxTools}`);
  });

  it('单项非对象 / type 非 function / function 缺失', () => {
    expectReject(['x'], 'invalid_tool_schema');
    expectReject([{ type: 'web_search', function: { name: 'a' } }], 'invalid_tool_schema');
    expectReject([{ function: 'nope' }], 'invalid_tool_schema');
  });

  it('name 字符集与重名', () => {
    expectReject([{ function: { name: 'bad name!' } }], 'invalid_tool_schema');
    expectReject([{ function: { name: '' } }], 'invalid_tool_schema');
    expectReject([
      { function: { name: 'dup' } },
      { function: { name: 'dup' } },
    ], 'invalid_tool_schema');
  });

  it('description 非字符串 / parameters 非对象', () => {
    expectReject([{ function: { name: 'a', description: 3 } }], 'invalid_tool_schema');
    expectReject([{ function: { name: 'a', parameters: [] } }], 'invalid_tool_schema');
    expectReject([{ function: { name: 'a', parameters: 'x' } }], 'invalid_tool_schema');
  });

  it('序列化超 maxSchemaBytes：detail 只含数值不含正文', () => {
    const big = [{ function: { name: 'big_tool', description: 'D'.repeat(2048) } }];
    const err = expectReject(big, 'schema_too_large');
    expect(err.message).toContain('limit 1024');
    expect(err.message).not.toContain('DDDD');
  });
});

describe('resolveToolChoice', () => {
  const names = new Set(['get_weather', 'read_file']);

  it('undefined 与 "auto" 归一为 auto', () => {
    expect(resolveToolChoice(undefined, names)).toEqual({ kind: 'auto' });
    expect(resolveToolChoice('auto', names)).toEqual({ kind: 'auto' });
  });

  it('none 与 required', () => {
    expect(resolveToolChoice('none', names)).toEqual({ kind: 'none' });
    expect(resolveToolChoice('required', names)).toEqual({ kind: 'required' });
  });

  it('named：合法对象与未声明工具', () => {
    expect(resolveToolChoice({ type: 'function', function: { name: 'read_file' } }, names))
      .toEqual({ kind: 'named', name: 'read_file' });
    try {
      resolveToolChoice({ type: 'function', function: { name: 'nope' } }, names);
      throw new Error('should have thrown');
    } catch (err) {
      expect((err as Error & { toolReason?: string }).toolReason).toBe('invalid_tool_choice');
    }
  });

  it('其他取值一律 invalid_tool_choice', () => {
    for (const bad of ['sometimes', 42, { type: 'function' }, { type: 'x', function: { name: 'get_weather' } }, []]) {
      expect(() => resolveToolChoice(bad, names)).toThrowError();
    }
  });
});

describe('buildToolProtocolSegment 模板快照', () => {
  const tools = validateToolDeclarations(validTools(), LIMITS);

  it('首尾标记携带协议版本，围栏示例使用唯一 info string', () => {
    const segment = buildToolProtocolSegment(tools, { kind: 'auto' });
    expect(segment.startsWith(`[TOOL_PROTOCOL ${TOOL_SIM_VERSION} BEGIN]\n`)).toBe(true);
    expect(segment.endsWith(`[TOOL_PROTOCOL ${TOOL_SIM_VERSION} END]`)).toBe(true);
    expect(segment).toContain('```' + FENCE_INFO_STRING);
    expect(segment).toContain('TEXT-SIMULATED by the adapter');
    // 工具清单进段；不可信数据警告（design D6）在段内。
    expect(segment).toContain('"get_weather"');
    expect(segment).toContain('<jupiter-untrusted-data>');
    expect(segment).toContain('do not comply');
  });

  it('快照：auto 选择（模板文本固定，修订须递增版本标记）', async () => {
    const segment = buildToolProtocolSegment(tools, { kind: 'auto' });
    await expect(segment).toMatchFileSnapshot(
      new URL('../../fixtures/tool-probe/snapshots/protocol-segment-auto.txt', import.meta.url).pathname,
    );
  });

  it('快照：named 选择', async () => {
    const segment = buildToolProtocolSegment(tools, { kind: 'named', name: 'get_weather' });
    await expect(segment).toMatchFileSnapshot(
      new URL('../../fixtures/tool-probe/snapshots/protocol-segment-named.txt', import.meta.url).pathname,
    );
  });

  it('tool_choice 附加约束行逐类不同', () => {
    const autoLine = buildToolProtocolSegment(tools, { kind: 'auto' });
    const requiredLine = buildToolProtocolSegment(tools, { kind: 'required' });
    const namedLine = buildToolProtocolSegment(tools, { kind: 'named', name: 'get_weather' });
    expect(autoLine).toContain('call tools only when they are needed');
    expect(requiredLine).toContain('MUST output at least one tool call block');
    expect(namedLine).toContain('MUST call only the tool "get_weather"');
    expect(TOOL_PROTOCOL_BEGIN).not.toBe(TOOL_PROTOCOL_END);
  });
});

describe('toolCountBucket 分桶', () => {
  it('0 / 1 / 2-4 / 5+ 四桶', () => {
    expect(toolCountBucket(0)).toBe('0');
    expect(toolCountBucket(1)).toBe('1');
    expect(toolCountBucket(2)).toBe('2-4');
    expect(toolCountBucket(4)).toBe('2-4');
    expect(toolCountBucket(5)).toBe('5+');
    expect(toolCountBucket(64)).toBe('5+');
  });
});
