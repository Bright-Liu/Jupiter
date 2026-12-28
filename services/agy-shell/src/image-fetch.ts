/**
 * 远程图像抓取与 SSRF 防护（add-multimodal-image-input tasks 2.4，design D4）。
 *
 * 仅在 AGY_SHELL_IMAGE_REMOTE_URL_MODE=allowlist-proxy 时使用；deny 模式在
 * 归一化层直接拒绝、不进入本模块。责任边界：
 * - DNS 全记录解析 + 逐 IP isBlockedIp（环回/私网/链路本地/元数据/唯一本地/IPv4 映射）；
 * - 以「解析后的 IP + Host 头」建连，抓取全程固定该 IP（防 DNS rebinding）；
 * - 手动跟随重定向至多 2 跳，每跳重新解析与校验，禁止降级进内网；
 * - 响应校验：200、Content-Type image/*、流式累计超限即断、总体超时；
 * - 字节做魔数嗅探（不信任 Content-Type），最终 MIME 取嗅探结果（白名单）。
 *
 * 只用 node 内置模块（node:dns/node:net/node:http/https），不引入新依赖。
 * DNS 解析与 HTTP 传输可注入（测试经本地 http server 覆盖拒绝路径，不访问真实外网）。
 */
import http from 'node:http';
import type { Readable } from 'node:stream';
import https from 'node:https';
import { isIP } from 'node:net';
import { promises as dnsPromises } from 'node:dns';

import { sniffImageMime, type ImageMediaType, type ImageRejectReason } from '@jupiter/contracts';

/** 抓取配置（design D4/D5：5s 连接 / 10s 总 / 2 跳；字节上限取单图限制）。 */
export interface ImageFetchConfig {
  maxBytes: number;
  connectTimeoutMs: number;
  totalTimeoutMs: number;
  maxRedirectHops: number;
  allowedHosts: readonly string[];
  /** passthrough 未证实不实现改写：true 时 rewriteRemoteImagesInline 直接跳过。 */
  remotePassthrough?: boolean;
}

/** 注入点：DNS 解析与 HTTP 传输（生产用默认实现；测试注入假件）。 */
export interface ImageFetchDeps {
  resolveDns: (hostname: string) => Promise<string[]>;
  request: (input: {
    https: boolean;
    ip: string;
    port: number;
    path: string;
    hostHeader: string;
    headers?: Record<string, string>;
  }) => Promise<{
    statusCode: number;
    headers: Record<string, string | string[] | undefined>;
    stream: Readable;
  }>;
}

function defaultResolveDns(hostname: string): Promise<string[]> {
  // resolve4/resolve6 都可能 rejects（ENOTFOUND），合流后由调用方判空。
  return Promise.allSettled([dnsPromises.resolve4(hostname), dnsPromises.resolve6(hostname)]).then(
    (results) =>
      results.flatMap((r) => (r.status === 'fulfilled' ? r.value : [])),
  );
}

function defaultRequest(input: {
  https: boolean;
  ip: string;
  port: number;
  path: string;
  hostHeader: string;
}): Promise<{
  statusCode: number;
  headers: Record<string, string | string[] | undefined>;
  stream: Readable;
}> {
  return new Promise((resolve, reject) => {
    const transport = input.https ? https : http;
    const req = transport.request(
      {
        // 关键：连接目标是解析后的 IP，Host 头保留原始主机名（TLS SNI 用 servername）。
        host: input.ip,
        servername: input.https ? input.hostHeader : undefined,
        port: input.port,
        path: input.path,
        headers: { host: input.hostHeader },
      },
      (res) => {
        resolve({
          statusCode: res.statusCode ?? 0,
          headers: res.headers,
          stream: res,
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

/** 主机名白名单匹配：精确或 `.suffix` 后缀；大小写不敏感。 */
function hostAllowed(hostname: string, allowlist: readonly string[]): boolean {
  const host = hostname.toLowerCase();
  return allowlist.some((entry) => {
    const rule = entry.trim().toLowerCase();
    if (rule === '') return false;
    return rule.startsWith('.') ? host.endsWith(rule) : host === rule;
  });
}

function isPrivateIPv4(octets: number[]): boolean {
  const [a, b] = octets;
  if (a === undefined) return true;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true;
  if (a === 127) return true;
  if (a === 169 && b === 254) return true; // 169.254/16 含云元数据
  if (a === 172 && b !== undefined && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

/**
 * isBlockedIp：SSRF 拒绝判定（design D4 步骤 2）。接受点分 IPv4 与冒分 IPv6
 * （含 zone 后缀剥离）。判定失败一律按 blocked 处理（fail closed）。
 */
export function isBlockedIp(ip: string): boolean {
  if (isIP(ip) === 0) return true;
  if (isIP(ip) === 4) {
    return isPrivateIPv4(ip.split('.').map((n) => Number.parseInt(n, 10)));
  }
  // IPv6：剥 zone，展开 IPv4 映射段 ::ffff:a.b.c.d。
  const bare = ip.split('%')[0]!.toLowerCase();
  if (bare === '::' || bare === '::1') return true;
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(bare);
  if (mapped !== null) {
    return isPrivateIPv4(mapped[1]!.split('.').map((n) => Number.parseInt(n, 10)));
  }
  // hextet 前缀判定：fc00::/7（ULA）与 fe80::/10（链路本地）。
  const first = bare.split(':')[0] ?? '';
  if (first === '') return true;
  const value = Number.parseInt(first, 16);
  if (Number.isNaN(value)) return true;
  if ((value & 0xfe00) === 0xfc00) return true; // fc00::/7
  if ((value & 0xffc0) === 0xfe80) return true; // fe80::/10
  return false;
}

export type ImageFetchResult =
  | { ok: true; base64: string; mimeType: ImageMediaType }
  | { ok: false; reason: ImageRejectReason };

interface FetchAttemptOk {
  statusCode: number;
  headers: Record<string, string | string[] | undefined>;
  stream: Readable;
}

/** 单跳读取：状态/类型预检 + 流式累计上限 + 魔数嗅探。 */
function readBody(
  attempt: FetchAttemptOk,
  maxBytes: number,
  totalDeadline: NodeJS.Timeout,
): Promise<{ ok: true; base64: string; mimeType: ImageMediaType } | { ok: false; reason: ImageRejectReason }> {
  return new Promise((resolve) => {
    const contentType = String(attempt.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
    if (!contentType.startsWith('image/')) {
      clearTimeout(totalDeadline);
      attempt.stream.destroy();
      resolve({ ok: false, reason: 'remote_content_type_unsupported' });
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    attempt.stream.on('data', (chunk: Buffer) => {
      size += chunk.byteLength;
      if (size > maxBytes) {
        clearTimeout(totalDeadline);
        attempt.stream.destroy();
        resolve({ ok: false, reason: 'image_too_large' });
        return;
      }
      chunks.push(chunk);
    });
    attempt.stream.on('error', () => {
      clearTimeout(totalDeadline);
      resolve({ ok: false, reason: 'remote_fetch_failed' });
    });
    attempt.stream.on('end', () => {
      clearTimeout(totalDeadline);
      const buffer = Buffer.concat(chunks);
      if (buffer.length === 0) {
        resolve({ ok: false, reason: 'remote_fetch_failed' });
        return;
      }
      const sniffed = sniffImageMime(new Uint8Array(buffer));
      if (sniffed === undefined) {
        resolve({ ok: false, reason: 'unsupported_mime' });
        return;
      }
      resolve({ ok: true, base64: buffer.toString('base64'), mimeType: sniffed });
    });
  });
}

/** 递归抓取单跳（内部）：解析→SSRF→建连→（重定向递归|读体）。 */
async function fetchOnce(
  urlString: string,
  config: ImageFetchConfig,
  deps: ImageFetchDeps,
  hopsUsed: number,
): Promise<ImageFetchResult> {
  let url: URL;
  try {
    url = new URL(urlString);
  } catch {
    return { ok: false, reason: 'invalid_url' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return { ok: false, reason: 'invalid_url' };
  if (url.username !== '' || url.password !== '' || url.hostname === '') {
    return { ok: false, reason: 'ssrf_blocked' };
  }
  // 字面 IP 主机（重定向常见目标）：跳过主机名白名单，直送 IP 校验——
  // blocked → ssrf_blocked；公网字面 IP 无法可靠白名单，一律拒绝（fail closed）。
  if (isIP(url.hostname) !== 0) {
    return isBlockedIp(url.hostname)
      ? { ok: false, reason: 'ssrf_blocked' }
      : { ok: false, reason: 'remote_host_not_allowed' };
  }
  if (!hostAllowed(url.hostname, config.allowedHosts)) {
    return { ok: false, reason: 'remote_host_not_allowed' };
  }
  const ips = await deps.resolveDns(url.hostname);
  if (ips.length === 0) return { ok: false, reason: 'remote_fetch_failed' };
  for (const ip of ips) {
    if (isBlockedIp(ip)) return { ok: false, reason: 'ssrf_blocked' };
  }
  // 反 rebinding：全程固定第一个解析 IP（校验已全绿）。
  const pinnedIp = ips[0]!;
  const port = url.port === '' ? (url.protocol === 'https:' ? 443 : 80) : Number(url.port);

  let attempt: FetchAttemptOk;
  try {
    attempt = await Promise.race([
      deps.request({
        https: url.protocol === 'https:',
        ip: pinnedIp,
        port,
        path: `${url.pathname}${url.search}`,
        hostHeader: url.hostname,
      }),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('connect_timeout')), config.connectTimeoutMs),
      ),
    ]);
  } catch {
    return { ok: false, reason: 'remote_fetch_failed' };
  }

  const totalDeadline = setTimeout(() => attempt.stream.destroy(), config.totalTimeoutMs);
  if ([301, 302, 303, 307, 308].includes(attempt.statusCode) && hopsUsed < config.maxRedirectHops) {
    clearTimeout(totalDeadline);
    attempt.stream.destroy();
    const location = attempt.headers.location;
    const next = Array.isArray(location) ? location[0] : location;
    if (next === undefined) return { ok: false, reason: 'remote_fetch_failed' };
    const nextUrl = new URL(next, url).toString();
    return fetchOnce(nextUrl, config, deps, hopsUsed + 1);
  }
  if (attempt.statusCode !== 200) {
    clearTimeout(totalDeadline);
    attempt.stream.destroy();
    return { ok: false, reason: 'remote_fetch_failed' };
  }
  return readBody(attempt, config.maxBytes, totalDeadline);
}

/**
 * 抓取远程图像（tasks 2.4）：allowlist-proxy 模式入口。成功返回 base64 与
 * 嗅探出的白名单 MIME；失败返回稳定 reason（ssrf_blocked/remote_fetch_failed/
 * remote_content_type_unsupported/unsupported_mime/image_too_large 等），
 * 绝不回传 URL 原文或重定向链。
 */
export async function fetchRemoteImage(
  urlString: string,
  config: ImageFetchConfig,
  deps: Partial<ImageFetchDeps> = {},
): Promise<ImageFetchResult> {
  const effective: ImageFetchDeps = {
    resolveDns: deps.resolveDns ?? defaultResolveDns,
    request: deps.request ?? defaultRequest,
  };
  return fetchOnce(urlString, config, effective, 0);
}

/**
 * allowlist-proxy 激活前处理（tasks 2.4/D4 步骤 6）：遍历请求 user 消息的 image_url
 * parts，远程 URL 经 fetchRemoteImage 抓取成功后**原位改写**为白名单 data URI，
 * 使下游翻译层只有一种图像来源（sync 校验/翻译无需感知远程模式）。
 * passthrough 模式未经探针证实不实现改写——本函数在 passthrough 下直接返回未改写
 * （翻译层继续按 remote_url 拒绝，行为等同 deny 但 message 注明待探针）。
 */
export async function rewriteRemoteImagesInline(
  messages: Array<{ role?: unknown; content?: unknown }>,
  config: ImageFetchConfig,
  deps: Partial<ImageFetchDeps> = {},
): Promise<{ ok: true; fetched: number } | { ok: false; index: number; reason: ImageRejectReason }> {
  if (config.remotePassthrough === true) return { ok: true, fetched: 0 };
  let fetched = 0;
  for (const message of messages) {
    if (message.role !== 'user' || !Array.isArray(message.content)) continue;
    for (let index = 0; index < message.content.length; index += 1) {
      const part = message.content[index];
      if (part === null || typeof part !== 'object') continue;
      const record = part as Record<string, unknown>;
      if (record.type !== 'image_url') continue;
      const raw =
        typeof record.image_url === 'string'
          ? record.image_url
          : typeof record.image_url === 'object' && record.image_url !== null
            ? (record.image_url as { url?: unknown }).url
            : undefined;
      if (typeof raw !== 'string' || raw.startsWith('data:')) continue;
      const result = await fetchRemoteImage(raw, config, deps);
      if (!result.ok) return { ok: false, index: fetched + index, reason: result.reason };
      record.image_url = { url: `data:${result.mimeType};base64,${result.base64}` };
      fetched += 1;
    }
  }
  return { ok: true, fetched };
}
