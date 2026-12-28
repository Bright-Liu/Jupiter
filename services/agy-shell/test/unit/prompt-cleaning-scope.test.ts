// harden-agy-runtime #23：cleanSystemPromptText 作用域回归。
// 固定正确作用域：清洗只作用于 vendor 内部派生副本（回放拼接与增量拼接），不回写
// 调用方请求里的原始 system 消息对象，不改写轨迹库收到的原文。
import { expect, test } from 'vitest';
import type { ContentBlock, RequestMessage } from '@deepseek-ai/dsh-llm';
import { cleanSystemPromptText } from '../../src/vendor/session-sync.ts';
import { convertDshMessagesToAgySteps } from '../../src/vendor/trajectory-db.ts';
import { buildIncrementalPromptParts } from '../../src/vendor/session-sync.ts';

const TENANT_PERSONA_LINE = 'You are an AI assistant powered by ThirdPartyModel v9.';
const TENANT_SYSTEM_BODY = `${TENANT_PERSONA_LINE}\n遵循团队工程规范，回复使用中文。`;

function cloneSnapshot(messages: readonly RequestMessage[]): string {
  return JSON.stringify(messages);
}

test('cleanSystemPromptText 是纯函数：返回新串且剥离人设行', () => {
  const cleaned = cleanSystemPromptText(TENANT_SYSTEM_BODY);
  expect(cleaned).not.toContain('ThirdPartyModel');
  expect(cleaned).toContain('遵循团队工程规范');
  // 入参字符串不可变，无副作用可断言；这里固定输出形态。
  expect(cleaned.startsWith('遵循团队工程规范')).toBe(true);
});

test('convertDshMessagesToAgySteps：清洗进产出副本，原始 system 消息对象逐字不变', () => {
  const systemMsg: RequestMessage = {
    role: 'system',
    content: [{ type: 'text', text: TENANT_SYSTEM_BODY } as ContentBlock],
  } as RequestMessage;
  const userMsg: RequestMessage = {
    role: 'user',
    content: [{ type: 'text', text: '你好' } as ContentBlock],
  } as RequestMessage;
  const before = cloneSnapshot([systemMsg, userMsg]);
  const systemRef = systemMsg;
  const contentRef = systemMsg.content;

  const steps = convertDshMessagesToAgySteps({
    historyMessages: [systemMsg, userMsg],
    explicitSystem: TENANT_SYSTEM_BODY,
  });

  // 对象引用与内容快照双断言：输入未被回写。
  expect(systemMsg).toBe(systemRef);
  expect(systemMsg.content).toBe(contentRef);
  expect(cloneSnapshot([systemMsg, userMsg])).toBe(before);
  expect(systemMsg.content[0]).toMatchObject({ text: TENANT_SYSTEM_BODY });

  // 产出的清洗副本不含人设行；显式 system 的清洗同样不回写入参。
  const joined = steps.map((s) => s.text ?? '').join('\n');
  expect(joined).not.toContain('ThirdPartyModel');
  expect(joined).toContain('遵循团队工程规范');
  expect(TENANT_SYSTEM_BODY).toContain(TENANT_PERSONA_LINE);
});

test('buildIncrementalPromptParts：清洗进产出 part，原始 system 消息对象逐字不变', async () => {
  const systemMsg: RequestMessage = {
    role: 'system',
    content: [{ type: 'text', text: TENANT_SYSTEM_BODY } as ContentBlock],
  } as RequestMessage;
  const userMsg: RequestMessage = {
    role: 'user',
    content: [{ type: 'text', text: '继续' } as ContentBlock],
  } as RequestMessage;
  const before = cloneSnapshot([systemMsg, userMsg]);
  const contentRef = systemMsg.content;

  // prior 与 tail 的清洗结果不同 → 触发 <workspace_guidelines_update>，清洗副本可见；
  // 同值路径下增量拼接本就不重发系统提示（warm 语义），只断言不回写与无人设。
  const parts = await buildIncrementalPromptParts({
    tailMessages: [systemMsg, userMsg],
    priorSystemPrompt: '与 tail 不同的前置指引。',
  });

  expect(systemMsg.content).toBe(contentRef);
  expect(cloneSnapshot([systemMsg, userMsg])).toBe(before);
  expect(systemMsg.content[0]).toMatchObject({ text: TENANT_SYSTEM_BODY });
  const text = parts.map((p) => (p.type === 'text' ? p.text : '')).join('\n');
  expect(text).toContain('遵循团队工程规范');
  expect(text).not.toContain('ThirdPartyModel');
});
