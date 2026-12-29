// GE 上游延迟探针：在 assistant-adapter Pod 内运行，复现 adapter 的精确出海路径。
// 用法（本机执行，docs/troubleshooting.md「上游延迟探针」节有完整判读）：
//   kubectl exec -i -n jupiter <adapter-pod> -- node - < docs/ge-upstream-probe.cjs
// 手动经 HTTPS_PROXY 建 CONNECT 隧道（Node22 fetch 不吃 env 代理，镜像无 undici/curl）。
// 依赖 Pod 内 env：GE_OAUTH_CREDENTIALS_DIR、HTTPS_PROXY、GE_PROJECT_ID、
// GE_LOCATION、GE_APP_ID、GE_ASSISTANT_ID（adapter 本身就在用，无需另配）。
// 只输出耗时与状态码，绝不输出令牌与密钥。
const net = require('net');
const tls = require('tls');
const fs = require('fs');

const DIR = process.env.GE_OAUTH_CREDENTIALS_DIR || '/etc/jupiter/ge-oauth';
const read = (k) => fs.readFileSync(`${DIR}/${k}`, 'utf8').trim();
const proxy = new URL(process.env.HTTPS_PROXY);
const cred = Buffer.from(
  `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`
).toString('base64');

function viaProxy(host, label) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const s = net.connect({ host: proxy.hostname, port: proxy.port }, () => {
      s.write(
        `CONNECT ${host}:443 HTTP/1.1\r\nHost: ${host}:443\r\nProxy-Authorization: Basic ${cred}\r\n\r\n`
      );
    });
    let buf = '';
    const onData = (d) => {
      buf += d.toString('latin1');
      if (!buf.includes('\r\n\r\n')) return;
      s.removeListener('data', onData);
      const statusLine = buf.split('\r\n')[0];
      if (!statusLine.includes(' 200 ')) {
        console.log(`[${label}] CONNECT_FAIL ${statusLine}`);
        s.destroy();
        resolve(null);
        return;
      }
      console.log(`[${label}] connect_ms=${Date.now() - t0}`);
      resolve(tls.connect({ socket: s, servername: host }));
    };
    s.on('data', onData);
    s.on('error', (e) => {
      console.log(`[${label}] PROXY_ERR ${e.message}`);
      resolve(null);
    });
    setTimeout(() => {
      console.log(`[${label}] CONNECT_TIMEOUT`);
      s.destroy();
      resolve(null);
    }, 20000).unref();
  });
}

async function post(host, path, headers, body, label, maxReadMs) {
  const sock = await viaProxy(host, label);
  if (!sock) return;
  const t0 = Date.now();
  const payload = Buffer.from(body);
  const req =
    `POST ${path} HTTP/1.1\r\n` +
    `Host: ${host}\r\n` +
    Object.entries({ ...headers, 'content-length': payload.length, connection: 'close' })
      .map(([k, v]) => `${k}: ${v}`)
      .join('\r\n') +
    `\r\n\r\n`;
  sock.write(req);
  sock.write(payload);
  let buf = Buffer.alloc(0);
  let headerDone = false;
  let reportedStatus = false;
  sock.on('data', (d) => {
    buf = Buffer.concat([buf, d]);
    if (!headerDone) {
      const idx = buf.indexOf('\r\n\r\n');
      if (idx === -1) return;
      headerDone = true;
      const head = buf.slice(0, idx).toString('latin1');
      const status = head.split('\r\n')[0];
      console.log(`[${label}] ttfb_ms=${Date.now() - t0} ${status}`);
      buf = buf.slice(idx + 4);
      if (!/ 2.. /.test(status)) {
        console.log(`[${label}] body_head=${buf.slice(0, 300).toString('utf8').replace(/[A-Za-z0-9_-]{20,}/g, '<tok>')}`);
        sock.destroy();
        process.exit(0);
      }
    } else if (buf.length > 0) {
      console.log(`[${label}] first_body_ms=${Date.now() - t0} bytes=${buf.length}`);
      console.log(`[${label}] body_head=${buf.slice(0, 200).toString('utf8').replace(/[A-Za-z0-9_-]{20,}/g, '<tok>')}`);
      sock.destroy();
      process.exit(0);
    }
  });
  sock.on('error', (e) => console.log(`[${label}] SOCK_ERR ${e.message}`));
  setTimeout(() => {
    console.log(`[${label}] READ_TIMEOUT after=${Date.now() - t0}ms`);
    sock.destroy();
    process.exit(0);
  }, maxReadMs).unref();
}

(async () => {
  const host0 = 'oauth2.googleapis.com';
  const sockA = await viaProxy(host0, 'A-mint-connect');
  if (!sockA) process.exit(1);
  const form = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: read('refresh_token'),
    client_id: read('client_id'),
    client_secret: read('client_secret'),
  }).toString();
  const mintT0 = Date.now();
  sockA.write(
    `POST /token HTTP/1.1\r\nHost: ${host0}\r\nContent-Type: application/x-www-form-urlencoded\r\nContent-Length: ${Buffer.byteLength(form)}\r\nConnection: close\r\n\r\n${form}`
  );
  let mb = Buffer.alloc(0);
  let access = '';
  sockA.on('data', (d) => {
    mb = Buffer.concat([mb, d]);
  });
  sockA.on('error', (e) => console.log(`[A-mint] SOCK_ERR ${e.message}`));
  await new Promise((r) => sockA.on('close', r).on('error', r));
  {
    const idx = mb.indexOf('\r\n\r\n');
    const status = idx === -1 ? 'NO_HEADERS' : mb.slice(0, idx).toString('latin1').split('\r\n')[0];
    const body = idx === -1 ? '' : mb.slice(idx + 4).toString('utf8');
    const m = body.match(/"access_token":\s*"([^"]+)"/);
    if (m) {
      access = m[1];
      const em = body.match(/"expires_in":\s*(\d{2,5})/);
      console.log(`[A-mint] ttfb_ms=${Date.now() - mintT0} ${status} expires_in=${em ? em[1] : '?'}`);
    } else {
      const em = body.match(/"error"\s*:\s*"([^"]+)"/);
      console.log(`[A-mint] FAIL ${status} err=${em ? em[1] : 'no_token_in_body'} body_bytes=${mb.length}`);
      const headEnd = mb.indexOf('\r\n\r\n');
      console.log(`[A-mint] resp_headers=${mb.slice(0, headEnd).toString('latin1').split('\r\n').slice(0, 12).join(' | ')}`);
      console.log(`[A-mint] resp_body_head=${body.slice(0, 300).replace(/[A-Za-z0-9_-]{20,}/g, '<tok>')}`);
      process.exit(1);
    }
  }
  if (!access) process.exit(1);

  const loc = process.env.GE_LOCATION || 'global';
  const host = loc === 'global' ? 'discoveryengine.googleapis.com' : `${loc}-discoveryengine.googleapis.com`;
  const path =
    `/v1/projects/${process.env.GE_PROJECT_ID}/locations/${loc}` +
    `/collections/default_collection/engines/${process.env.GE_APP_ID}` +
    `/assistants/${process.env.GE_ASSISTANT_ID}:streamAssist?alt=sse`;
  await post(
    host,
    path,
    {
      authorization: `Bearer ${access}`,
      'x-goog-user-project': process.env.GE_PROJECT_ID,
      'content-type': 'application/json',
    },
    JSON.stringify({ query: { text: '回复OK两个字母即可' } }),
    'B-stream',
    60000
  );
})();
