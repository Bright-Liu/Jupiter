import { describe, expect, it } from 'vitest';

import {
  FakeSeatAgent,
  PENDING_DISPATCH,
  type SeatAgentClient,
  type SeatDispatchRequest,
  type SeatDispatchResult,
} from '../../src/scheduling/seat-agent.js';

/**
 * FakeSeatAgent 单测（tasks.md 2.3 前半：seat-agent 客户端端口与 fake）。
 *
 * 红线钉子：cancel 语义与 AbortSignal 行为必须真实可用——Task 6 派发与 Task 12
 * 双副本测试全部踩在这个 fake 上。对挂起中的 dispatch cancel 后，该 dispatch 以
 * `{ ok: false, outcome: 'client_cancelled', retryable: false }` 结束；对已完成的
 * dispatch cancel 为 no-op；req.signal 已 abort 时 dispatch 立即返回 client_cancelled。
 */

/** 构造一个 dispatch 请求样本，缺省值即一次普通派发，测试只覆盖关心的字段。 */
function makeReq(overrides: Partial<SeatDispatchRequest> = {}): SeatDispatchRequest {
  return {
    identityId: 'identity-1',
    model: 'gemini-2.5-pro',
    correlationId: 'corr-1',
    attemptId: 'attempt-1',
    ...overrides,
  };
}

/** 脚本项样本：成功结果。 */
const OK_FIRST: SeatDispatchResult = { ok: true, attemptRef: 'ref-1', upstreamSessionId: 'us-1' };

/** 脚本项样本：第二个成功结果（与第一个字段不同，用于断言顺序）。 */
const OK_SECOND: SeatDispatchResult = { ok: true, attemptRef: 'ref-2', upstreamSessionId: 'us-2' };

/** client_cancelled 结果的逐字期望值（brief 钉死，不得多字段少字段）。 */
const CLIENT_CANCELLED: SeatDispatchResult = { ok: false, outcome: 'client_cancelled', retryable: false };

/**
 * 断言一个 promise 在一个宏任务之后仍未结束（挂起）。
 * 附 then 同时接 resolve 与 reject，避免探测期间出现 unhandled rejection。
 */
async function expectStillPending(promise: Promise<SeatDispatchResult>): Promise<void> {
  let settled = false;
  void promise.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(settled).toBe(false);
}

describe('FakeSeatAgent', () => {
  it('满足 SeatAgentClient 端口（编译期钉子）', () => {
    const port: SeatAgentClient = new FakeSeatAgent();
    expect(port.dispatch).toBeTypeOf('function');
    expect(port.cancel).toBeTypeOf('function');
  });

  describe('脚本顺序返回', () => {
    it('逐次弹出脚本项：两次 dispatch 按脚本顺序返回并记录每次调用', async () => {
      const agent = new FakeSeatAgent([OK_FIRST, OK_SECOND]);
      const req1 = makeReq({ attemptId: 'attempt-1' });
      const req2 = makeReq({ attemptId: 'attempt-2', model: 'gemini-2.5-flash' });

      await expect(agent.dispatch(req1)).resolves.toEqual(OK_FIRST);
      await expect(agent.dispatch(req2)).resolves.toEqual(OK_SECOND);

      expect(agent.dispatchCalls).toHaveLength(2);
      expect(agent.dispatchCalls[0]).toEqual(req1);
      expect(agent.dispatchCalls[1]).toEqual(req2);
    });

    it('函数脚本项收到本次 dispatch 的 req，返回值作为结果', async () => {
      const agent = new FakeSeatAgent([
        (req) => ({ ok: true, attemptRef: `ref-${req.attemptId}`, upstreamSessionId: 'us-fn' }),
      ]);
      const req = makeReq({ attemptId: 'attempt-7', upstreamSessionId: 'us-prev' });

      await expect(agent.dispatch(req)).resolves.toEqual({
        ok: true,
        attemptRef: 'ref-attempt-7',
        upstreamSessionId: 'us-fn',
      });
    });

    it('脚本耗尽后 dispatch 以异常结束（测试脚本没预估到的调用必须响亮失败）', async () => {
      const agent = new FakeSeatAgent([OK_FIRST]);
      await expect(agent.dispatch(makeReq())).resolves.toEqual(OK_FIRST);
      await expect(agent.dispatch(makeReq({ attemptId: 'attempt-2' }))).rejects.toThrow(/脚本已耗尽/);
    });
  });

  describe('挂起模式（deferred promise）', () => {
    it('挂起 dispatch 不结束，可从外部 resolve 成功结果', async () => {
      const agent = new FakeSeatAgent([() => PENDING_DISPATCH]);
      const req = makeReq({ attemptId: 'attempt-1' });
      const promise = agent.dispatch(req);

      await expectStillPending(promise);

      expect(agent.pendingDispatches).toHaveLength(1);
      const handle = agent.pendingDispatches[0]!;
      expect(handle.req).toEqual(req);
      // 挂起中的 dispatch 尚无结果，其 attemptRef 即调度器在结果返回前唯一持有的 req.attemptId。
      expect(handle.attemptRef).toBe('attempt-1');

      const resolved: SeatDispatchResult = { ok: true, attemptRef: 'ref-9', upstreamSessionId: 'us-9' };
      handle.resolve(resolved);

      await expect(promise).resolves.toEqual(resolved);
      expect(agent.pendingDispatches).toHaveLength(0);
    });

    it('外部以 timeout outcome 结束挂起 dispatch', async () => {
      const agent = new FakeSeatAgent([() => PENDING_DISPATCH]);
      const promise = agent.dispatch(makeReq());
      const handle = agent.pendingDispatches[0]!;

      const timedOut: SeatDispatchResult = { ok: false, outcome: 'timeout', retryable: false };
      handle.resolve(timedOut);

      await expect(promise).resolves.toEqual(timedOut);
    });

    it('外部以 upstream_error outcome 结束挂起 dispatch（带 errorClass 与 httpStatus）', async () => {
      const agent = new FakeSeatAgent([() => PENDING_DISPATCH]);
      const promise = agent.dispatch(makeReq());
      const handle = agent.pendingDispatches[0]!;

      const upstreamError: SeatDispatchResult = {
        ok: false,
        outcome: 'upstream_error',
        errorClass: 'server_error',
        httpStatus: 503,
        retryable: true,
      };
      handle.resolve(upstreamError);

      await expect(promise).resolves.toEqual(upstreamError);
    });

    it('外部 reject 使 dispatch promise 以异常结束（超出结果契约，供测派发器兜底）', async () => {
      const agent = new FakeSeatAgent([() => PENDING_DISPATCH]);
      const promise = agent.dispatch(makeReq());
      const handle = agent.pendingDispatches[0]!;

      handle.reject(new Error('agent 崩溃'));

      await expect(promise).rejects.toThrow('agent 崩溃');
      expect(agent.pendingDispatches).toHaveLength(0);
    });
  });

  describe('cancel 语义', () => {
    it('cancel 挂起中的 dispatch：该 dispatch 以 client_cancelled 逐字值结束', async () => {
      const agent = new FakeSeatAgent([() => PENDING_DISPATCH]);
      const promise = agent.dispatch(makeReq({ attemptId: 'attempt-1' }));
      await expectStillPending(promise);

      await expect(agent.cancel('attempt-1')).resolves.toBeUndefined();

      await expect(promise).resolves.toEqual(CLIENT_CANCELLED);
      expect(agent.cancelCalls).toEqual(['attempt-1']);
      expect(agent.pendingDispatches).toHaveLength(0);
    });

    it('cancel 后再从外部 resolve 是 no-op：结果仍是 client_cancelled', async () => {
      const agent = new FakeSeatAgent([() => PENDING_DISPATCH]);
      const promise = agent.dispatch(makeReq());
      const handle = agent.pendingDispatches[0]!;

      await agent.cancel(handle.attemptRef);
      handle.resolve({ ok: true, attemptRef: 'late-ref', upstreamSessionId: 'late-us' });

      await expect(promise).resolves.toEqual(CLIENT_CANCELLED);
    });

    it('cancel 已完成的 dispatch 为 no-op：不抛错、无副作用', async () => {
      const agent = new FakeSeatAgent([OK_FIRST]);
      await expect(agent.dispatch(makeReq({ attemptId: 'attempt-1' }))).resolves.toEqual(OK_FIRST);

      await expect(agent.cancel('ref-1')).resolves.toBeUndefined();
      await expect(agent.cancel('never-existed')).resolves.toBeUndefined();

      // 两次 cancel 都被记录，但没有任何挂起残留，dispatch 记录不变。
      expect(agent.cancelCalls).toEqual(['ref-1', 'never-existed']);
      expect(agent.dispatchCalls).toHaveLength(1);
      expect(agent.pendingDispatches).toHaveLength(0);
    });
  });

  describe('AbortSignal', () => {
    it('req.signal 已 abort 时 dispatch 立即返回 client_cancelled 且不消耗脚本', async () => {
      const agent = new FakeSeatAgent([OK_FIRST]);
      const controller = new AbortController();
      controller.abort();

      await expect(agent.dispatch(makeReq({ signal: controller.signal }))).resolves.toEqual(CLIENT_CANCELLED);

      // 取消路径绕过脚本（没有发生上游调用），脚本项留给真正发生的派发。
      await expect(agent.dispatch(makeReq({ attemptId: 'attempt-2' }))).resolves.toEqual(OK_FIRST);
      expect(agent.dispatchCalls).toHaveLength(2);
    });

    it('挂起中 signal abort：dispatch 以 client_cancelled 结束并清空挂起', async () => {
      const agent = new FakeSeatAgent([() => PENDING_DISPATCH]);
      const controller = new AbortController();
      const promise = agent.dispatch(makeReq({ signal: controller.signal }));
      await expectStillPending(promise);
      expect(agent.pendingDispatches).toHaveLength(1);

      controller.abort();

      await expect(promise).resolves.toEqual(CLIENT_CANCELLED);
      expect(agent.pendingDispatches).toHaveLength(0);
    });

    it('已完成的 dispatch 不受同一 signal 后续 abort 影响', async () => {
      const agent = new FakeSeatAgent([OK_FIRST]);
      const controller = new AbortController();
      const promise = agent.dispatch(makeReq({ signal: controller.signal }));
      await expect(promise).resolves.toEqual(OK_FIRST);

      controller.abort();
      await expect(promise).resolves.toEqual(OK_FIRST);
    });
  });
});
