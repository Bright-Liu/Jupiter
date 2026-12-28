// add-multimodal-image-input tasks 2.4：SSRF 防护单测（注入 DNS 与本地 http server，
// 不访问真实外网）。覆盖：环回/元数据/私网/[::1]/IPv4 映射拒绝、重定向跳内网/超跳、
// 超大响应、错 Content-Type、chunked 超限、公网放行路径（经本地 server+注入 DNS）。
import http from 'node:http';
import { afterAll, beforeAll, expect, test } from 'vitest';

import { fetchRemoteImage, isBlockedIp, type ImageFetchConfig, type ImageFetchDeps } from '../../src/image-fetch.ts';

const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

const CONFIG: ImageFetchConfig = {
  maxBytes: 1 * 1024 * 1024,
  connectTimeoutMs: 5000,
  totalTimeoutMs: 10000,
  maxRedirectHops: 2,
  allowedHosts: ['img.example.com', '.allowed.example', 'private.example.com', 'metadata.example.com', 'loopback6.example.com', 'mapped.example.com'],
};

test('isBlockedIp：拒绝面全覆盖', () => {
  for (const ip of ['127.0.0.1', '127.8.8.8', '169.254.169.254', '10.0.0.1', '172.16.0.1', '172.31.255.1', '192.168.1.1', '0.0.0.0', '::1', 'fe80::1', 'fc00::1', '::ffff:10.0.0.1', '::ffff:169.254.169.254', 'not-an-ip']) {
    expect(isBlockedIp(ip), ip).toBe(true);
  }
  for (const ip of ['93.184.216.34', '8.8.8.8', '2606:4700::6810:85e5']) {
    expect(isBlockedIp(ip), ip).toBe(false);
  }
});

let server: http.Server;
let serverPort = 0;
let lastRequestPath = '';
let serveMode: 'png' | 'redirect-private' | 'redirect-loop' | 'big' | 'bad-type' | 'chunked-big' = 'png';

beforeAll(async () => {
  server = http.createServer((req, res) => {
    lastRequestPath = req.url ?? '';
    if (serveMode === 'redirect-private') {
      res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' });
      res.end();
      return;
    }
    if (serveMode === 'redirect-loop') {
      res.writeHead(302, { location: '/next' });
      res.end();
      return;
    }
    if (serveMode === 'big') {
      res.writeHead(200, { 'content-type': 'image/png', 'content-length': String(2 * 1024 * 1024) });
      res.end(Buffer.alloc(2 * 1024 * 1024, 0x89));
      return;
    }
    if (serveMode === 'bad-type') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<html></html>');
      return;
    }
    if (serveMode === 'chunked-big') {
      res.writeHead(200, { 'content-type': 'image/png' });
      const chunk = Buffer.alloc(512 * 1024, 0x89);
      for (let i = 0; i < 4; i += 1) res.write(chunk);
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'image/png' });
    res.end(PNG_BYTES);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  serverPort = (server.address() as { port: number }).port;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

/** 注入 DNS（把 img.example.com 固定解析到本地端口可达形态）+ 注入传输到本地 server。 */
function localDeps(): ImageFetchDeps {
  return {
    resolveDns: async (hostname) => {
      if (hostname === 'img.example.com' || hostname.endsWith('.allowed.example')) return ['93.184.216.34'];
      if (hostname === 'private.example.com') return ['10.0.0.1'];
      if (hostname === 'metadata.example.com') return ['169.254.169.254'];
      if (hostname === 'loopback6.example.com') return ['::1'];
      if (hostname === 'mapped.example.com') return ['::ffff:10.0.0.1'];
      return [];
    },
    request: async (input) =>
      // SSRF 校验全过后，注入传输把请求打到本地 server（绕过真实公网 IP）。
      new Promise((resolve, reject) => {
        const req = http.request(
          { host: '127.0.0.1', port: serverPort, path: input.path, headers: { host: input.hostHeader } },
          (res) => resolve({ statusCode: res.statusCode ?? 0, headers: res.headers, stream: res }),
        );
        req.on('error', reject);
        req.end();
      }),
  };
}

test('公网放行路径：注入 DNS+传输下抓取成功并嗅探 PNG', async () => {
  serveMode = 'png';
  const result = await fetchRemoteImage(`http://img.example.com:${serverPort}/a.png`, CONFIG, localDeps());
  expect(result.ok).toBe(true);
  if (result.ok) {
    expect(result.mimeType).toBe('image/png');
    expect(result.base64).toBe(PNG_BYTES.toString('base64'));
  }
});

test.each([
  ['http://private.example.com/a.png', 'ssrf_blocked'],
  ['http://metadata.example.com/a.png', 'ssrf_blocked'],
  ['http://loopback6.example.com/a.png', 'ssrf_blocked'],
  ['http://mapped.example.com/a.png', 'ssrf_blocked'],
])('SSRF 拒绝：%s → %s', async (url, reason) => {
  serveMode = 'png';
  const result = await fetchRemoteImage(url, CONFIG, localDeps());
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.reason).toBe(reason);
});

test('重定向跳入内网被拒（ssrf_blocked）', async () => {
  serveMode = 'redirect-private';
  const result = await fetchRemoteImage(`http://img.example.com:${serverPort}/redir`, CONFIG, localDeps());
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.reason).toBe('ssrf_blocked');
});

test('重定向超 2 跳被拒（remote_fetch_failed）', async () => {
  serveMode = 'redirect-loop';
  const result = await fetchRemoteImage(`http://img.example.com:${serverPort}/loop`, CONFIG, localDeps());
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.reason).toBe('remote_fetch_failed');
});

test('超大 Content-Length 响应流式超限（image_too_large）', async () => {
  serveMode = 'big';
  const result = await fetchRemoteImage(`http://img.example.com:${serverPort}/big.png`, CONFIG, localDeps());
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.reason).toBe('image_too_large');
});

test('chunked 无声明长度累计超限（image_too_large）', async () => {
  serveMode = 'chunked-big';
  const result = await fetchRemoteImage(`http://img.example.com:${serverPort}/chunked.png`, CONFIG, localDeps());
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.reason).toBe('image_too_large');
});

test('错 Content-Type 拒绝（remote_content_type_unsupported）', async () => {
  serveMode = 'bad-type';
  const result = await fetchRemoteImage(`http://img.example.com:${serverPort}/page`, CONFIG, localDeps());
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.reason).toBe('remote_content_type_unsupported');
});

test('主机不在白名单拒绝（remote_host_not_allowed）', async () => {
  const result = await fetchRemoteImage(`http://evil.example.com:${serverPort}/a.png`, CONFIG, localDeps());
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.reason).toBe('remote_host_not_allowed');
});

test('十进制 IP 编码（2130706433=127.0.0.1）被白名单拒绝', async () => {
  const result = await fetchRemoteImage('http://2130706433/a.png', CONFIG, localDeps());
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.reason).toBe('ssrf_blocked');
});
