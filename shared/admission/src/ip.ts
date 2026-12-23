import ipaddr from 'ipaddr.js';

import { AppError } from './errors.js';

/**
 * IP/CIDR 严格解析、来源 IP 解析与白名单匹配（纯逻辑，design.md §5、specs/caller-access「来源网络限制」）。
 *
 * 本文件是运行时正本（自 services/seat-router 的 callers/validation.ts 与
 * admission/source-ip.ts 逐字迁入）；seat-router 侧改为 re-export，行为零变化。
 *
 * 两个默认值刻意相反，评审与后续维护者请勿「统一」：
 * - 来源白名单：空列表 = 放行（spec：「未配置时表示不限制来源」；brief Step 3：空白名单放行）。
 * - 模型授权（model-match.ts）：空列表 = 全部拒绝（spec：未明确授权的模型一律 403，fail closed）。
 *
 * 解析口径与写入侧校验完全一致（复用 isValidCidrEntry）：
 * 拒绝 `127.1`、`0x7f.0.0.1` 等宽松 IPv4 形态与 `/33`、`/129` 等越界前缀，先判形态再交给 ipaddr.js。
 */

const IPV4_DOTTED_QUAD = /^\d{1,3}(\.\d{1,3}){3}$/;

/**
 * ipaddr.js 的 parse 接受 '127.1'、'0x7f.0.0.1' 等宽松 IPv4 形态；平台所有 IP/CIDR 入口
 * （白名单写入、可信代理配置、X-Forwarded-For 解析）统一用本函数先挡掉宽松形态。
 * 导出给来源 IP 读侧复用，保证读侧解析与写入侧校验同一口径。
 */
export function isStrictIp(value: string): boolean {
  const looksLikeIp = IPV4_DOTTED_QUAD.test(value) || value.includes(':');
  if (!looksLikeIp) return false;
  try {
    ipaddr.parse(value);
    return true;
  } catch {
    return false;
  }
}

/** 单条来源白名单：精确 IPv4/IPv6 地址，或 `<地址>/<前缀>`（前缀范围由 ipaddr.js 校验）。 */
export function isValidCidrEntry(entry: unknown): entry is string {
  if (typeof entry !== 'string' || entry.length === 0 || entry.trim() !== entry) return false;
  const slashIndex = entry.indexOf('/');
  if (slashIndex === -1) return isStrictIp(entry);
  const address = entry.slice(0, slashIndex);
  const prefixText = entry.slice(slashIndex + 1);
  if (!isStrictIp(address) || !/^\d+$/.test(prefixText)) return false;
  try {
    ipaddr.parseCIDR(entry);
    return true;
  } catch {
    return false;
  }
}

/** 归一化后的纯 IP 字符串；parse 失败返回 null。与写入侧同一严格口径（拒绝 127.1 等宽松形态）。 */
function parseStrictIp(value: string): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed !== value || !isStrictIp(trimmed)) return null;
  try {
    const parsed = ipaddr.parse(trimmed);
    // IPv4-mapped IPv6（::ffff:a.b.c.d，双栈 socket 常见形态）还原为 IPv4，
    // 使对端地址能与 IPv4 可信网段/白名单直接比较。kind() 不是类型判别式，需显式收窄。
    let normalized: ipaddr.IPv4 | ipaddr.IPv6 = parsed;
    if (parsed.kind() === 'ipv6' && (parsed as ipaddr.IPv6).isIPv4MappedAddress()) {
      normalized = (parsed as ipaddr.IPv6).toIPv4Address();
    }
    return normalized.toString();
  } catch {
    return null;
  }
}

/** 判断 IP 字符串是否命中 CIDR 列表；解析失败或地址族不同一律视为未命中（不抛内部错误）。 */
function matchesCidrs(ipText: string, cidrs: readonly string[]): boolean {
  const ip = parseStrictIp(ipText);
  if (ip === null) return false;
  const parsed = ipaddr.parse(ip);
  for (const entry of cidrs) {
    // 白名单/可信网段条目与写入侧同一道严格校验；非法条目跳过而不是崩溃（写入侧已拦截，此处兜底）。
    if (!isValidCidrEntry(entry)) continue;
    // 无 '/' 的条目是精确地址（isValidCidrEntry 已保证形态），直接按地址全等比较；
    // ipaddr.parseCIDR 只接受带前缀的形态，不在这里调用。
    if (!entry.includes('/')) {
      if (parseStrictIp(entry) === ip) return true;
      continue;
    }
    try {
      const [network, prefix] = ipaddr.parseCIDR(entry);
      if (network.kind() !== parsed.kind()) continue;
      if (parsed.match(network, prefix)) return true;
    } catch {
      continue;
    }
  }
  return false;
}

/**
 * 解析本次请求的真实客户端来源 IP（design.md §5）。
 *
 * - 对端地址不在 `trustedProxyCidrs` 内：忽略 `X-Forwarded-For`，直接返回对端地址
 *   （spec「伪造转发头」场景：直连调用方不能借转发头绕过白名单）。
 * - 对端在可信网段内：从转发链最右侧向左取第一个不在可信网段的地址作为客户端地址；
 *   链上全部可信或出现非法条目时回退对端地址（design：「非法 XFF 回退 remote address」由 brief Step 3 固化）。
 * - 返回值始终是归一化后的纯 IP 字符串（无 ::ffff: 前缀、IPv6 小写压缩形式），可直接入库审计。
 */
export function resolveSourceIp(
  remoteAddress: string,
  forwardedFor: string | string[] | undefined,
  trustedProxyCidrs: readonly string[]
): string {
  // 可信网段为空时没有任何对端可被信任，XFF 必然不可采信（TRUSTED_PROXY_CIDRS 默认为空）。
  const remote = parseStrictIp(remoteAddress) ?? remoteAddress;
  const header = Array.isArray(forwardedFor) ? forwardedFor.join(',') : forwardedFor;
  if (typeof header !== 'string' || header.trim().length === 0) return remote;
  if (!matchesCidrs(remote, trustedProxyCidrs)) return remote;

  const entries = header.split(',').map((entry) => entry.trim()).filter((entry) => entry.length > 0);
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const candidate = parseStrictIp(entries[index] ?? '');
    // 非法条目无法定位客户端：整条转发头不可信，回退对端地址。
    if (candidate === null) return remote;
    if (!matchesCidrs(candidate, trustedProxyCidrs)) return candidate;
  }
  // 全部转发条目都是可信代理：客户端就是对端本身。
  return remote;
}

/**
 * 检查来源 IP 是否在接入方白名单内（spec「来源网络限制」）。
 * 空白名单 = 不限制来源（放行）；非空白名单要求命中至少一条精确 IP 或 CIDR。
 * 未命中抛 403 `source_ip_not_allowed`；来源地址本身不可解析时拒绝（fail closed）。
 */
export function assertSourceAllowed(sourceIp: string, allowedCidrs: readonly string[]): void {
  if (parseStrictIp(sourceIp) === null) {
    throw new AppError('request source ip could not be determined', { code: 'source_ip_not_allowed' });
  }
  if (allowedCidrs.length === 0) return;
  if (!matchesCidrs(sourceIp, allowedCidrs)) {
    throw new AppError('request source ip is not in the caller allowlist', { code: 'source_ip_not_allowed' });
  }
}
