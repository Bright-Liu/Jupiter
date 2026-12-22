// Task 4（tasks.md 2.1）：vendor 回环 MCP 桥的隔离回归测试（简报 Step 1 断言 a–e）。
// 只钉 vendor mcp-bridge.ts 的既有行为，不改 vendor。断言与 vendor 行为的对应关系：
//   a) LoopbackMcpBridge.ensureStarted() 以 server.listen(0, '127.0.0.1') 独占回环绑定；
//   b/c/d) #handleHttpRequest 对「令牌查不到 endpoint 或 req.url !== endpoint.path」一律 401，
//          响应体固定为 {"error":"Unauthorized MCP session token"}，不含任何令牌值；
//   e) 绑死 127.0.0.1 后，本机非回环地址无法建立 TCP 连接。
import net from 'node:net';
import os from 'node:os';
import http from 'node:http';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { LoopbackMcpBridge, McpSessionEndpoint } from '../../src/vendor/mcp-bridge.ts';

const TOKEN_HEADER = 'x-dsh-mcp-token';

interface HttpResult {
  status: number;
  body: string;
}

/** 向桥发一条 POST 请求，token 传 undefined 表示不带令牌头。 */
function postJson(
  base: string,
  path: string,
  token: string | undefined,
  body: unknown,
  timeoutMs = 5_000,
): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      new URL(path, base),
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(token === undefined ? {} : { [TOKEN_HEADER]: token }),
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }),
        );
      },
    );
    req.on('timeout', () => req.destroy(new Error(`request timed out after ${timeoutMs}ms`)));
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

/** MCP initialize 握手请求体。 */
function initializeRpc(id: number): unknown {
  return {
    jsonrpc: '2.0',
    id,
    method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'mcp-isolation-test', version: '0.0.0' } },
  };
}

/** 取本机一个非回环 IPv4 地址；沙箱里可能没有，返回 undefined 由用例自行 skip。 */
function findNonLoopbackIpv4(): string | undefined {
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const addr of addrs ?? []) {
      if (addr.family === 'IPv4' && !addr.internal) return addr.address;
    }
  }
  return undefined;
}

let bridge: LoopbackMcpBridge;
let baseUrl: string;
let endpointA: McpSessionEndpoint;
let endpointB: McpSessionEndpoint;

beforeAll(async () => {
  bridge = new LoopbackMcpBridge();
  baseUrl = await bridge.ensureStarted();
  endpointA = await bridge.createSessionEndpoint({ maxToolOutputBytes: 4096, batchWindowMs: 0 });
  endpointB = await bridge.createSessionEndpoint({ maxToolOutputBytes: 4096, batchWindowMs: 0 });
});

afterAll(async () => {
  await bridge.close();
});

describe('MCP 桥回环与令牌隔离（spec：身份目录与 MCP 隔离）', () => {
  test('a) bridge 启动后监听地址为 127.0.0.1，endpoint 的 ACP URL host 也是 127.0.0.1', async () => {
    const base = new URL(baseUrl);
    expect(base.hostname).toBe('127.0.0.1');
    // listen(0) 取临时端口，必须是真实端口而非 0 或空
    expect(Number.parseInt(base.port, 10)).toBeGreaterThan(0);

    const acp = endpointA.toAcpMcpServerConfig();
    expect(acp.type).toBe('http');
    const acpUrl = new URL(acp.url);
    expect(acpUrl.hostname).toBe('127.0.0.1');
    expect(acpUrl.pathname).toBe(endpointA.path);
    expect(acpUrl.pathname.startsWith('/mcp/')).toBe(true);
  });

  test('b) 会话 A 令牌 + 会话 B 路径 → 401 拒绝，响应体不含任一会话令牌', async () => {
    // 先做正向对照：A 令牌 + A 路径应正常握手，证明拒绝只源于令牌与路径不配对
    const ok = await postJson(baseUrl, endpointA.path, endpointA.token, initializeRpc(1));
    expect(ok.status).toBe(200);
    expect(ok.body).toContain('"name":"dsh"');

    const cross = await postJson(baseUrl, endpointB.path, endpointA.token, initializeRpc(2));
    expect(cross.status).toBe(401);
    expect(cross.body).not.toContain(endpointA.token);
    expect(cross.body).not.toContain(endpointB.token);
  });

  test('c) 正确令牌 + 篡改路径 → 401 拒绝', async () => {
    const tampered = `${endpointA.path}/tampered`;
    const res = await postJson(baseUrl, tampered, endpointA.token, initializeRpc(3));
    expect(res.status).toBe(401);
    expect(res.body).not.toContain(endpointA.token);
  });

  test('d) 无令牌请求 → 401 拒绝（会话路径与基础路径都拒绝）', async () => {
    const noTokenOnSessionPath = await postJson(baseUrl, endpointA.path, undefined, initializeRpc(4));
    expect(noTokenOnSessionPath.status).toBe(401);
    expect(noTokenOnSessionPath.body).not.toContain(endpointA.token);

    const noTokenOnBasePath = await postJson(baseUrl, '/mcp', undefined, initializeRpc(5));
    expect(noTokenOnBasePath.status).toBe(401);
  });

  test('e) 从本机非回环地址不可达：TCP 连接被拒绝或超时', async (ctx) => {
    const nonLoopbackIp = findNonLoopbackIpv4();
    if (!nonLoopbackIp) {
      // 沙箱无非回环地址时按简报约定 skip，不算失败
      ctx.skip();
    }
    const port = Number.parseInt(new URL(baseUrl).port, 10);

    const outcome = await new Promise<'refused' | 'timeout' | 'reachable'>((resolve) => {
      const socket = net.connect({ host: nonLoopbackIp, port, timeout: 5_000 });
      socket.once('connect', () => {
        socket.destroy();
        resolve('reachable');
      });
      socket.once('timeout', () => {
        socket.destroy();
        resolve('timeout');
      });
      socket.once('error', (err: NodeJS.ErrnoException) => {
        socket.destroy();
        resolve(err.code === 'ETIMEDOUT' ? 'timeout' : 'refused');
      });
    });

    // 简报约定 ECONNREFUSED/超时均算不可达；防火墙丢包的环境会表现为超时
    expect(outcome, `桥只绑 127.0.0.1，从 ${nonLoopbackIp}:${port} 不应可达`).not.toBe('reachable');
  });
});
