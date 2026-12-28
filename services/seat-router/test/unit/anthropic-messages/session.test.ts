import { describe, expect, it } from 'vitest';

import { extractPromptFingerprint } from '../../../src/routes/chat-dispatch.js';
import { toCanonicalMessages } from '../../../src/routes/anthropic-translate.js';
import { resolveSessionKey } from '../../../src/scheduling/session-resolver.js';
import { buildMessagesApp, injectMessages } from './helpers.js';

/**
 * 会话键与粘滞口径（add-anthropic-messages-api tasks.md 4.5，design D9）：
 * 同一多轮对话两次请求产生深度相等的 DispatchRoundRequest.session；system 提升后
 * 与等价 chat completions 请求（同一指纹夹具）交叉断言 sessionKey 口径一致。
 */

const CALLER_ID = 'caller-1';

/** 同一多轮对话（system + 两轮历史 + 本轮）的 Anthropic 形态。 */
const MULTITURN_BODY = {
  model: 'claude-sonnet-x',
  max_tokens: 256,
  system: '你是测试助手',
  messages: [
    { role: 'user', content: '第一轮问题' },
    { role: 'assistant', content: '第一轮回答' },
    { role: 'user', content: '第二轮问题' },
  ],
};

/** 等价的 chat completions 形态（system 提升 + 同历史）。 */
const EQUIVALENT_CHAT_MESSAGES = [
  { role: 'system', content: '你是测试助手' },
  { role: 'user', content: '第一轮问题' },
  { role: 'assistant', content: '第一轮回答' },
  { role: 'user', content: '第二轮问题' },
];

describe('会话键与粘滞（tasks 4.5）', () => {
  it('produces deep-equal sessions for two identical multi-turn /v1/messages requests', async () => {
    const recorded: unknown[] = [];
    const makeApp = async (): Promise<ReturnType<typeof buildMessagesApp>> =>
      buildMessagesApp({
        async dispatchRound(req) {
          recorded.push(JSON.parse(JSON.stringify({ session: req.session })));
          req.sink?.onHeaders({ status: 200, contentType: 'application/json', upstreamSessionId: null });
          req.sink?.write(
            new TextEncoder().encode(
              JSON.stringify({
                id: 'c',
                choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
              }),
            ),
          );
          req.sink?.end();
          return { status: 'completed', identityId: 'agy-aaa' };
        },
      });

    const first = await makeApp();
    const firstResult = await injectMessages(first.app, MULTITURN_BODY);
    expect(firstResult.statusCode).toBe(200);
    const second = await makeApp();
    const secondResult = await injectMessages(second.app, MULTITURN_BODY);
    expect(secondResult.statusCode).toBe(200);

    expect(recorded).toHaveLength(2);
    expect(recorded[0]).toEqual(recorded[1]);
  });

  it('matches the session key of an equivalent chat completions fingerprint (cross-protocol parity)', () => {
    const canonical = toCanonicalMessages(MULTITURN_BODY);
    const anthropicFingerprint = extractPromptFingerprint(canonical.messages);
    const chatFingerprint = extractPromptFingerprint(EQUIVALENT_CHAT_MESSAGES);

    // 指纹逐段一致（[system 文本, 首条 user 文本]）。
    expect(anthropicFingerprint).toEqual(chatFingerprint);
    expect(anthropicFingerprint).toEqual(['你是测试助手', '第一轮问题']);

    // 同 callerId 下 resolveSessionKey 产物深度相等（sessionKey 口径一致，D9）。
    const anthropicSession = resolveSessionKey({ callerId: CALLER_ID, promptFingerprint: anthropicFingerprint });
    const chatSession = resolveSessionKey({ callerId: CALLER_ID, promptFingerprint: chatFingerprint });
    expect(anthropicSession).toEqual(chatSession);
  });

  it('falls back to the first user text when no system is present', () => {
    const canonical = toCanonicalMessages({
      model: 'm',
      max_tokens: 8,
      messages: [{ role: 'user', content: '仅一条' }],
    });
    expect(extractPromptFingerprint(canonical.messages)).toEqual(['仅一条']);
  });
});
