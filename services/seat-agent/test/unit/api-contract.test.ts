// Task 10 Step 1（tasks.md 3.4）：内部 HTTP 接口契约测试（简报七条 a–g 逐字）。
//
// a) start 已 ready 身份 → 409；b) rounds 打到 unknown 身份 → 404 identity_not_found；
// c) stop 带在途回合 → 409 且 body 含 activeRounds；d) cancel unknown → 404；
// e) drain 二连 → 第二次 409；f) 无认证 + token 配置 → 401 且不执行 start/stop/drain；
// g) rounds 转发：stub agy-shell（本地 http server 返回固定 OpenAI 响应）→ 200 且 body
//    透传，请求头 correlation/attempt 到达 stub。
//
// 测试策略：a–f 用 fastify inject + 预置桩实例（InstanceRegistry 直填）；g 的转发链
// inject 测不了真实网络转发，按预检裁决用 fastify listen(0) 起真 server + node:http
// 桩上游后 fetch。SSE 直通在本文件钉「分片透传」；客户端断开断上游的全链路进程测试
// 留给 Task 11 的 drain 测试顺带覆盖（真实 agy-shell 进程参与才能钉断开传播）。
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { describe, expect, test } from 'vitest';
import { createServer } from '../../src/server.ts';
import { InstanceRegistry, type InstanceLike } from '../../src/instance.ts';
import type { InstanceState } from '../../src/instance-state.ts';

/** 桩实例：状态/在途回合数/上游端口可控，markBusy/markIdle/stop 调用有记录。 */
interface StubInstance extends InstanceLike {
  readonly markBusyCalls: number;
  readonly markIdleCalls: number;
  readonly stopCalls: number;
}

function makeStub(identityId: string, state: InstanceState, activeRounds = 0, port?: number): StubInstance {
  let busyCalls = 0;
  let idleCalls = 0;
  let stopCalls = 0;
  return {
    identityId,
    state,
    health: () => ({ identityId, state, activeRounds, lastActivityAt: null }),
    ...(port !== undefined ? { shell: { port } } : {}),
    get markBusyCalls() {
      return busyCalls;
    },
    get markIdleCalls() {
      return idleCalls;
    },
    get stopCalls() {
      return stopCalls;
    },
    markBusy: () => {
      busyCalls += 1;
    },
    markIdle: () => {
      idleCalls += 1;
    },
    stop: async () => {
      stopCalls += 1;
    },
  };
}

/** 桩实例工厂：createServer 的 instanceFactory 注入面（返回已启动实例）。 */
function stubFactory(...stubs: StubInstance[]) {
  return async (identityId: string): Promise<InstanceLike> => {
    const found = stubs.find((s) => s.identityId === identityId);
    if (found === undefined) throw new Error(`工厂未预备身份 ${identityId}`);
    return found;
  };
}

/** contracts 关联 ID 形态：correlation 8-128 位 [A-Za-z0-9._:-]，attempt 为 att_<uuid>。 */
const CORRELATION_ID = 'req_contract-test-1';
const attemptId = (): string => `att_${randomUUID()}`;

/** 简报逐字的 rounds 请求体形态。 */
function roundBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    correlation_id: CORRELATION_ID,
    attempt_id: attemptId(),
    session_key: 'sess-contract-1',
    model: 'agy-model',
    messages: [{ role: 'user', content: 'hi' }],
    ...overrides,
  };
}

/** 桩上游固定返回的 OpenAI completion。 */
const FIXED_COMPLETION = {
  id: 'chatcmpl-contract',
  object: 'chat.completion',
  created: 1_766_100_000,
  model: 'agy-model',
  choices: [{ index: 0, message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }],
};

interface StubUpstream {
  port: number;
  close: () => Promise<void>;
  /** chat 请求观测：头、体、次数。 */
  seen: { headers: http.IncomingHttpHeaders; body: string; count: number };
  /** cancel 路由观测：收到的 roundId 列表。 */
  cancelledRoundIds: string[];
  /** 放行挂起的 chat 应答（gated 模式下测试手动放行）。 */
  release: () => void;
}

/**
 * 桩 agy-shell，复刻其路由语义：
 * - POST /v1/chat/completions：json 模式回固定 completion；gated 模式挂起应答直至
 *   release()（钉在途回合 cancel）；sse 模式回 text/event-stream 分两片（钉 SSE 直通）。
 * - POST /internal/rounds/:roundId/cancel：记录 roundId，回 {cancelled:true, roundId}。
 */
async function startStubUpstream(mode: 'json' | 'gated' | 'sse' = 'json'): Promise<StubUpstream> {
  const seen: StubUpstream['seen'] = { headers: {}, body: '', count: 0 };
  const cancelledRoundIds: string[] = [];
  let releaseChat: (() => void) | undefined;
  const release = (): void => {
    releaseChat?.();
  };
  const upstream = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const url = req.url ?? '';
      if (/^\/internal\/rounds\/[^/]+\/cancel$/.test(url) && req.method === 'POST') {
        const roundId = decodeURIComponent(url.split('/')[3] ?? '');
        cancelledRoundIds.push(roundId);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ cancelled: true, roundId }));
        return;
      }
      seen.headers = req.headers;
      seen.body = Buffer.concat(chunks).toString('utf8');
      seen.count += 1;
      if (mode === 'sse') {
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'he' } }] })}\n\n`);
        setTimeout(() => {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'llo' } }] })}\n\n`);
          res.write('data: [DONE]\n\n');
          res.end();
        }, 20);
        return;
      }
      const respond = (): void => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(FIXED_COMPLETION));
      };
      if (mode === 'gated') {
        releaseChat = respond;
        return;
      }
      respond();
    });
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  return {
    port: (upstream.address() as AddressInfo).port,
    close: () => new Promise<void>((resolve) => upstream.close(() => resolve())),
    seen,
    cancelledRoundIds,
    release,
  };
}

/** 起真 seat-agent server（listen 0）并返回 fetch 基址；测试结束时统一关闭。 */
async function listen(server: ReturnType<typeof createServer>): Promise<string> {
  await server.listen({ port: 0, host: '127.0.0.1' });
  const addr = server.server.address() as AddressInfo;
  return `http://127.0.0.1:${addr.port}`;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('start 路由（POST /v1/identities/:identityId/start）', () => {
  test('a) 已 ready 身份 → 409 instance_busy', async () => {
    const registry = new InstanceRegistry([makeStub('agy-a', 'ready')]);
    const server = createServer(registry, {});
    const res = await server.inject({ method: 'POST', url: '/v1/identities/agy-a/start' });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: { code: 'instance_busy' } });
    await server.close();
  });

  test('未知身份 + 合法 id：走工厂拉起 → 202 {state}', async () => {
    const fresh = makeStub('agy-new', 'ready');
    const registry = new InstanceRegistry();
    const server = createServer(registry, { instanceFactory: stubFactory(fresh) });
    const res = await server.inject({ method: 'POST', url: '/v1/identities/agy-new/start' });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ state: 'ready' });
    expect(registry.get('agy-new')).toBe(fresh);
    await server.close();
  });

  test('身份目录分配失败（id 未过白名单）→ 400', async () => {
    const registry = new InstanceRegistry();
    const server = createServer(registry, { instanceFactory: stubFactory() });
    const res = await server.inject({ method: 'POST', url: '/v1/identities/UPPER_CASE/start' });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: { code: 'invalid_identity_id' } });
    expect(registry.list()).toHaveLength(0);
    await server.close();
  });
});

describe('rounds 路由（POST /v1/identities/:identityId/rounds）', () => {
  test('b) unknown 身份 → 404 identity_not_found', async () => {
    const server = createServer(new InstanceRegistry(), {});
    const res = await server.inject({ method: 'POST', url: '/v1/identities/nope/rounds', payload: roundBody() });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ error: { code: 'identity_not_found' } });
    await server.close();
  });

  test('实例非 ready/busy → 503 identity_unavailable_local（本地码后缀 _local，区别于 contracts draft 码 identity_unavailable）', async () => {
    for (const state of ['starting', 'idle', 'unhealthy', 'draining', 'stopped'] as const) {
      const registry = new InstanceRegistry([makeStub(`agy-x-${state}`, state, 0, 40_000)]);
      const server = createServer(registry, {});
      const res = await server.inject({ method: 'POST', url: `/v1/identities/agy-x-${state}/rounds`, payload: roundBody() });
      expect(res.statusCode).toBe(503);
      expect(res.json()).toMatchObject({ error: { code: 'identity_unavailable_local' } });
      await server.close();
    }
  });

  test('g) 转发：200 且 body 透传，correlation/attempt/session 头到达桩，busy 计数闭合', async () => {
    const upstream = await startStubUpstream('json');
    const stub = makeStub('agy-g', 'ready', 0, upstream.port);
    const server = createServer(new InstanceRegistry([stub]), {});
    const base = await listen(server);
    try {
      const attempt = attemptId();
      const res = await fetch(`${base}/v1/identities/agy-g/rounds`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(roundBody({ attempt_id: attempt, session_key: 'sess-g' })),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(FIXED_COMPLETION);
      expect(upstream.seen.headers['x-jupiter-correlation-id']).toBe(CORRELATION_ID);
      expect(upstream.seen.headers['x-jupiter-attempt-id']).toBe(attempt);
      expect(upstream.seen.headers['x-agy-session']).toBe('sess-g');
      // 转发体剥离关联字段，只剩 OpenAI 面（model/messages/stream）。
      expect(JSON.parse(upstream.seen.body)).toEqual({ model: 'agy-model', messages: [{ role: 'user', content: 'hi' }] });
      // busy 计数接线：转发前 markBusy、结束后 markIdle 各一次。
      expect(stub.markBusyCalls).toBe(1);
      expect(stub.markIdleCalls).toBe(1);
      // 回合登记随转发结束注销：cancel 表已空。
      const cancel = await server.inject({ method: 'POST', url: `/v1/rounds/${attempt}/cancel` });
      expect(cancel.statusCode).toBe(404);
    } finally {
      await server.close();
      await upstream.close();
    }
  });

  test('stream_options（add-anthropic-messages-api tasks 3.4）：include_usage 透传、缺失不产生键、坏类型 400', async () => {
    const upstream = await startStubUpstream('json');
    const stub = makeStub('agy-so', 'ready', 0, upstream.port);
    const server = createServer(new InstanceRegistry([stub]), {});
    const base = await listen(server);
    try {
      // 1) 携带 {include_usage:true}：转发体出现等值 stream_options。
      const withOption = await fetch(`${base}/v1/identities/agy-so/rounds`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(roundBody({ stream_options: { include_usage: true } })),
      });
      expect(withOption.status).toBe(200);
      expect(JSON.parse(upstream.seen.body)).toEqual({
        model: 'agy-model',
        messages: [{ role: 'user', content: 'hi' }],
        stream_options: { include_usage: true },
      });

      // 2) 不带 stream_options（回归面）：转发体不出现该键（g 测试已钉，此处再钉一次省读两文件）。
      const without = await fetch(`${base}/v1/identities/agy-so/rounds`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(roundBody()),
      });
      expect(without.status).toBe(200);
      expect(JSON.parse(upstream.seen.body)).not.toHaveProperty('stream_options');

      // 3) 坏类型：非对象与非布尔 include_usage 均 400 invalid_request。
      for (const bad of ['yes', { include_usage: 'true' }]) {
        const res = await fetch(`${base}/v1/identities/agy-so/rounds`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(roundBody({ stream_options: bad })),
        });
        expect(res.status).toBe(400);
        expect(await res.json()).toMatchObject({ error: { code: 'invalid_request' } });
      }
    } finally {
      await server.close();
      await upstream.close();
    }
  });

  test('在途回合 cancel：透传桩 cancel 路由并回传上游响应；回合结束后注销', async () => {
    const upstream = await startStubUpstream('gated');
    const stub = makeStub('agy-cancel', 'ready', 0, upstream.port);
    const server = createServer(new InstanceRegistry([stub]), {});
    const base = await listen(server);
    try {
      const attempt = attemptId();
      // gated 模式：chat 请求挂起在桩上游，回合保持在途。
      const chatPromise = fetch(`${base}/v1/identities/agy-cancel/rounds`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(roundBody({ attempt_id: attempt })),
      });
      await delay(50); // 等回合登记完成
      const cancel = await fetch(`${base}/v1/rounds/${attempt}/cancel`, { method: 'POST' });
      expect(cancel.status).toBe(200);
      expect(await cancel.json()).toEqual({ cancelled: true, roundId: attempt });
      expect(upstream.cancelledRoundIds).toEqual([attempt]);

      // 放行 chat 应答：回合结算、注销、busy 计数闭合。
      upstream.release();
      expect((await chatPromise).status).toBe(200);
      await delay(20);
      expect(stub.markIdleCalls).toBe(1);
      const lateCancel = await server.inject({ method: 'POST', url: `/v1/rounds/${attempt}/cancel` });
      expect(lateCancel.statusCode).toBe(404);
      expect(lateCancel.json()).toMatchObject({ error: { code: 'round_not_found' } });
    } finally {
      await server.close();
      await upstream.close();
    }
  });

  test('SSE 直通：stream:true 时 content-type 与分片原样透传给客户端（断开传播进程测试归 Task 11）', async () => {
    const upstream = await startStubUpstream('sse');
    const stub = makeStub('agy-sse', 'ready', 0, upstream.port);
    const server = createServer(new InstanceRegistry([stub]), {});
    const base = await listen(server);
    try {
      const res = await fetch(`${base}/v1/identities/agy-sse/rounds`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(roundBody({ stream: true })),
      });
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('text/event-stream; charset=utf-8');
      const text = await res.text();
      expect(text).toContain('"he"');
      expect(text).toContain('"llo"');
      expect(text.trimEnd().endsWith('data: [DONE]')).toBe(true);
      expect(stub.markIdleCalls).toBe(1);
      expect(JSON.parse(upstream.seen.body)).toEqual({
        model: 'agy-model',
        messages: [{ role: 'user', content: 'hi' }],
        stream: true,
      });
    } finally {
      await server.close();
      await upstream.close();
    }
  });

  test('上游不可达（shell 已死）→ 502，markIdle 仍闭合', async () => {
    const stub = makeStub('agy-dead', 'ready', 0, 40_001);
    const server = createServer(new InstanceRegistry([stub]), {});
    const res = await server.inject({ method: 'POST', url: '/v1/identities/agy-dead/rounds', payload: roundBody() });
    expect(res.statusCode).toBe(502);
    expect(res.json()).toMatchObject({ error: { code: 'round_upstream_unreachable' } });
    expect(stub.markBusyCalls).toBe(1);
    expect(stub.markIdleCalls).toBe(1);
    await server.close();
  });
});

describe('stop 路由（POST /v1/identities/:identityId/stop）', () => {
  test('c) 带在途回合 → 409 且 body 含 activeRounds', async () => {
    const stub = makeStub('agy-c', 'busy', 2);
    const server = createServer(new InstanceRegistry([stub]), {});
    const res = await server.inject({ method: 'POST', url: '/v1/identities/agy-c/stop' });
    expect(res.statusCode).toBe(409);
    const body = res.json() as { error: { code: string }; activeRounds: number };
    expect(body.error.code).toBe('instance_busy');
    expect(body.activeRounds).toBe(2);
    expect(stub.stopCalls).toBe(0);
    await server.close();
  });

  test('无在途回合 → 202 且 stop 执行；unknown 身份 → 404', async () => {
    const stub = makeStub('agy-stop-ok', 'ready', 0);
    const server = createServer(new InstanceRegistry([stub]), {});
    const ok = await server.inject({ method: 'POST', url: '/v1/identities/agy-stop-ok/stop' });
    expect(ok.statusCode).toBe(202);
    expect(stub.stopCalls).toBe(1);
    const missing = await server.inject({ method: 'POST', url: '/v1/identities/nope/stop' });
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toMatchObject({ error: { code: 'identity_not_found' } });
    await server.close();
  });
});

describe('cancel 路由（POST /v1/rounds/:roundId/cancel）', () => {
  test('d) unknown roundId → 404', async () => {
    const server = createServer(new InstanceRegistry([makeStub('agy-d', 'ready')]), {});
    const res = await server.inject({ method: 'POST', url: `/v1/rounds/${attemptId()}/cancel` });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ error: { code: 'round_not_found' } });
    await server.close();
  });
});

describe('drain 路由（POST /v1/drain）', () => {
  test('e) drain 二连 → 第一次 200 {completed:true}，第二次 409', async () => {
    const server = createServer(new InstanceRegistry(), {});
    const first = await server.inject({ method: 'POST', url: '/v1/drain', payload: {} });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({ completed: true, unfinished: [] });
    const second = await server.inject({ method: 'POST', url: '/v1/drain', payload: {} });
    expect(second.statusCode).toBe(409);
    expect(second.json()).toMatchObject({ error: { code: 'drain_in_progress' } });
    await server.close();
  });

  test('drain 期间 rounds 被拒（503 identity_unavailable_local）', async () => {
    const stub = makeStub('agy-drain', 'ready', 0, 40_002);
    const server = createServer(new InstanceRegistry([stub]), {});
    const first = await server.inject({ method: 'POST', url: '/v1/drain', payload: {} });
    expect(first.statusCode).toBe(200);
    const res = await server.inject({ method: 'POST', url: '/v1/identities/agy-drain/rounds', payload: roundBody() });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ error: { code: 'identity_unavailable_local' } });
    await server.close();
  });
});

describe('认证边界（token 已配置）', () => {
  test('f) 无认证 → start/stop/rounds/cancel/drain 全部 401 且不执行（registry 状态未变、排空未进入）', async () => {
    const stub = makeStub('agy-f', 'ready', 0);
    const registry = new InstanceRegistry([stub]);
    const server = createServer(registry, { authToken: 'svc-token-t10' });
    const startRes = await server.inject({ method: 'POST', url: '/v1/identities/agy-f/start' });
    expect(startRes.statusCode).toBe(401);
    const stopRes = await server.inject({ method: 'POST', url: '/v1/identities/agy-f/stop' });
    expect(stopRes.statusCode).toBe(401);
    const roundsRes = await server.inject({ method: 'POST', url: '/v1/identities/agy-f/rounds', payload: roundBody() });
    expect(roundsRes.statusCode).toBe(401);
    const cancelRes = await server.inject({ method: 'POST', url: `/v1/rounds/${attemptId()}/cancel` });
    expect(cancelRes.statusCode).toBe(401);
    const drainRes = await server.inject({ method: 'POST', url: '/v1/drain' });
    expect(drainRes.statusCode).toBe(401);

    // spec「未认证管理请求不执行启动、停止或排空」：registry 状态未变、stop 未执行。
    expect(registry.list()).toHaveLength(1);
    expect(registry.get('agy-f')?.state).toBe('ready');
    expect(stub.stopCalls).toBe(0);
    expect(stub.markBusyCalls).toBe(0);
    // 排空未进入：带正确 token 再 drain 仍是首次（200 而非 409）。
    const authorizedDrain = await server.inject({
      method: 'POST',
      url: '/v1/drain',
      headers: { authorization: 'Bearer svc-token-t10' },
    });
    expect(authorizedDrain.statusCode).toBe(200);
    await server.close();
  });
});
