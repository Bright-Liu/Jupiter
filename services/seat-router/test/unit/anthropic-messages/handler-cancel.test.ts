import { describe, expect, it } from 'vitest';

import type { DispatchRoundRequest } from '../../../src/scheduling/dispatch-service.js';
import {
  buildMessagesApp,
  injectMessages,
  parseSse,
  sseRoleFrame,
  sseTextFrame,
} from './helpers.js';

/**
 * 客户端取消传播（add-anthropic-messages-api tasks.md 4.3）：
 * request.raw 'aborted' 触发处理器的三信号 AbortController，dispatchRound 收到同一
 * signal。两个场景——派发入口已 abort（不发上游）、流式中途 abort（截断不补
 * message_stop）。粘滞与租约由 DispatchService/生命周期钩子负责（chat 已覆盖同构
 * 语义），本文件钉处理器层的信号接线与收尾行为。
 */

describe('取消传播（tasks 4.3）', () => {
  it('aborts before dispatch work: signal observed, no upstream writes, silent close', async () => {
    const upstreamWrites: number[] = [];
    const { app, requests, rawRequest } = buildMessagesApp({
      async dispatchRound(req) {
        // 派发入口即断（客户端在准入后、回合开始前断开的等价物）：
        // 在 request.raw 上同步触发 aborted，处理器挂的三信号监听会 abort 同一 controller。
        rawRequest().emit('aborted');
        if (req.signal?.aborted) {
          return { status: 'cancelled' };
        }
        upstreamWrites.push(1);
        return { status: 'completed', identityId: 'agy-aaa' };
      },
    });

    const result = await injectMessages(app);
    // 取消终态：静默收尾（hijack + end），无成功信封、无错误信封。
    expect(result.statusCode).toBe(200);
    expect(result.payload).toBe('');
    expect(requests[0]?.signal?.aborted).toBe(true);
    expect(upstreamWrites).toHaveLength(0);
    expect(result.payload).not.toContain('message_stop');
  });

  it('aborts mid-stream: connection truncates without message_stop or message_delta', async () => {
    const { app, requests, rawRequest } = buildMessagesApp({
      async dispatchRound(req) {
        const sink = req.sink;
        sink?.onHeaders({ status: 200, contentType: 'text/event-stream', upstreamSessionId: null });
        sink?.write(
          new TextEncoder().encode(
            [sseRoleFrame(), sseTextFrame('流已开始的一半')].join(''),
          ),
        );
        // 流中客户端断开：同步触发 aborted 并等待 signal 收敛。
        rawRequest().emit('aborted');
        if (req.signal?.aborted) {
          return { status: 'cancelled' };
        }
        return { status: 'completed', identityId: 'agy-aaa' };
      },
    });

    const result = await injectMessages(app, {
      model: 'claude-sonnet-x',
      messages: [{ role: 'user', content: '你好' }],
      max_tokens: 16,
      stream: true,
    });
    expect(requests[0]?.signal?.aborted).toBe(true);
    const events = parseSse(result.payload);
    // 已发头：截断收尾——不补 message_stop / message_delta / error 帧（spec 4.3 场景）。
    expect(events.map((e) => e.event)).toEqual([
      'message_start',
      'ping',
      'content_block_start',
      'content_block_delta',
    ]);
    expect(result.payload).not.toContain('message_stop');
  });
});
