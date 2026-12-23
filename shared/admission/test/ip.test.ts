import { describe, expect, it } from 'vitest';

import { AppError, assertSourceAllowed, isStrictIp, isValidCidrEntry, resolveSourceIp } from '@jupiter/admission';

/**
 * IP/CIDR 严格校验与来源 IP 解析（自 seat-router test/unit/source-ip.test.ts 与
 * test/unit/caller-validation.test.ts 的相关用例迁入，import 改共享包路径）。
 *
 * 语义基线：
 * - 空白名单 = 不限制来源（spec：「未配置时表示不限制来源」），与模型授权的空列表全拒是两个不同默认值。
 * - 只有对端地址在可信代理网段内才采信 X-Forwarded-For；否则一律用对端地址，防伪造。
 * - 可信代理场景从转发链最右端向左取第一个不在可信网段的地址作为客户端地址。
 * - IP/CIDR 解析与写入侧校验同等严格：拒绝 `127.1`、`0x7f.0.0.1`、`/33` 等宽松形态。
 */

/** 断言抛出来源拒绝错误：AppError + code source_ip_not_allowed + HTTP 403。 */
function expectSourceRejected(fn: () => unknown): void {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught, 'expected source-ip check to deny').toBeInstanceOf(AppError);
  const error = caught as AppError;
  expect(error.code).toBe('source_ip_not_allowed');
  expect(error.statusCode).toBe(403);
}

describe('isStrictIp（严格 IP 形态）', () => {
  it('accepts dotted-quad IPv4 and IPv6 forms', () => {
    expect(isStrictIp('10.0.0.1')).toBe(true);
    expect(isStrictIp('192.168.1.1')).toBe(true);
    expect(isStrictIp('::1')).toBe(true);
    expect(isStrictIp('2001:db8::1')).toBe(true);
  });

  it.each([
    ['127.1', '省略中间八位组的宽松写法'],
    ['0x7f.0.0.1', '十六进制写法'],
    ['256.0.0.1', 'IPv4 八位组越界'],
    ['not-an-ip', '纯文本'],
    ['', '空串'],
    ['10.0.0.1 ', '尾部空格'],
    ['sk-seat-not-an-ip', '带字母的明文'],
  ])('rejects loose form %j (%s)', (value) => {
    expect(isStrictIp(value)).toBe(false);
  });
});

describe('isValidCidrEntry（单条白名单条目）', () => {
  it('accepts CIDRs, plain IPv4/IPv6 addresses and the zero route', () => {
    expect(isValidCidrEntry('10.0.0.0/8')).toBe(true);
    expect(isValidCidrEntry('192.168.1.1')).toBe(true);
    expect(isValidCidrEntry('::1')).toBe(true);
    expect(isValidCidrEntry('2001:db8::/32')).toBe(true);
    expect(isValidCidrEntry('0.0.0.0/0')).toBe(true);
  });

  it.each([
    ['10.0.0.0/33', 'IPv4 前缀超界'],
    ['2001:db8::/129', 'IPv6 前缀超界'],
    ['10.0.0.0/-1', '负前缀'],
    ['10.0.0.0/abc', '非数字前缀'],
    ['10.0.0.0/8/9', '两段斜杠'],
    ['256.0.0.1', 'IPv4 八位组越界'],
    ['127.1', '省略中间八位组的宽松写法'],
    ['0x7f.0.0.1', '十六进制写法'],
    ['not-an-ip', '纯文本'],
    ['10.0.0.0/8 ', '尾部空格'],
    ['', '空串'],
  ])('rejects entry %j (%s)', (entry) => {
    expect(isValidCidrEntry(entry)).toBe(false);
  });

  it('rejects non-string values instead of throwing', () => {
    expect(isValidCidrEntry(42)).toBe(false);
    expect(isValidCidrEntry(null)).toBe(false);
    expect(isValidCidrEntry(undefined)).toBe(false);
  });
});

describe('resolveSourceIp（无转发头）', () => {
  it('returns the remote address when no X-Forwarded-For header is present', () => {
    expect(resolveSourceIp('127.0.0.1', undefined, ['10.0.0.0/8'])).toBe('127.0.0.1');
    expect(resolveSourceIp('203.0.113.5', '', ['10.0.0.0/8'])).toBe('203.0.113.5');
  });

  it('normalizes the remote address to a plain IP string', () => {
    // 大写/长形式 IPv6 归一化为 ipaddr.js 的标准字符串；IPv4-mapped 形态还原为 IPv4。
    expect(resolveSourceIp('2001:DB8::0001', undefined, [])).toBe('2001:db8::1');
    expect(resolveSourceIp('::ffff:203.0.113.5', undefined, [])).toBe('203.0.113.5');
  });
});

describe('resolveSourceIp（对端不是可信代理：忽略 XFF）', () => {
  it('ignores X-Forwarded-For when the peer is not a trusted proxy（spec：伪造转发头场景）', () => {
    const source = resolveSourceIp('203.0.113.5', '10.9.9.9, 10.0.0.2', ['10.0.0.0/8']);
    expect(source).toBe('203.0.113.5');
  });

  it('ignores X-Forwarded-For when the trusted list is empty（默认配置无可信代理）', () => {
    expect(resolveSourceIp('203.0.113.5', '10.0.0.2', [])).toBe('203.0.113.5');
  });

  it('does not trust a proxy whose entry uses a loose form（0x7f.0.0.1、/33）', () => {
    // 可信列表里的宽松 IPv4 形态与越界前缀不能生效：对端不被视为可信代理，XFF 一律忽略。
    expect(resolveSourceIp('127.0.0.1', '203.0.113.9', ['0x7f.0.0.1/8'])).toBe('127.0.0.1');
    expect(resolveSourceIp('127.0.0.1', '203.0.113.9', ['127.0.0.0/33'])).toBe('127.0.0.1');
    expect(resolveSourceIp('::1', '203.0.113.9', ['::1/129'])).toBe('::1');
  });
});

describe('resolveSourceIp（对端是可信代理：从右向左取第一个非可信地址）', () => {
  const TRUSTED = ['10.0.0.0/8'];

  it('takes the rightmost untrusted entry as the client address', () => {
    expect(resolveSourceIp('10.0.0.2', '203.0.113.7, 10.0.0.2', TRUSTED)).toBe('203.0.113.7');
  });

  it('skips a chain of trusted proxies from right to left', () => {
    expect(resolveSourceIp('10.0.0.2', '203.0.113.7, 10.0.0.9, 10.0.0.2', TRUSTED)).toBe('203.0.113.7');
  });

  it('falls back to the remote address when every forwarded entry is trusted（全可信边界）', () => {
    expect(resolveSourceIp('10.0.0.2', '10.0.0.9, 10.0.0.2', TRUSTED)).toBe('10.0.0.2');
  });

  it('falls back to the remote address when a forwarded entry is unparseable（非法 XFF 回退）', () => {
    expect(resolveSourceIp('10.0.0.2', '203.0.113.7, not-an-ip, 10.0.0.2', TRUSTED)).toBe('10.0.0.2');
    // 宽松 IPv4 形态（127.1）按同一严格口径视为非法。
    expect(resolveSourceIp('10.0.0.2', '127.1', TRUSTED)).toBe('10.0.0.2');
  });

  it('supports IPv6 trusted proxies and IPv6 forwarded chains', () => {
    // 可信代理在 2001:db8:ffff::/48，客户端在 /48 之外。
    const trustedV6 = ['2001:db8:ffff::/48', '10.0.0.0/8'];
    expect(resolveSourceIp('2001:db8:ffff::2', '2001:db8:aaaa::1, 2001:db8:ffff::2', trustedV6)).toBe(
      '2001:db8:aaaa::1'
    );
    // 链上全是可信 IPv6 代理：回退对端地址。
    expect(resolveSourceIp('2001:db8:ffff::2', '2001:db8:ffff::1, 2001:db8:ffff::2', trustedV6)).toBe(
      '2001:db8:ffff::2'
    );
  });

  it('matches an IPv4-mapped remote address against IPv4 trusted CIDRs', () => {
    // 双栈 sockets 常见形态：对端报告为 ::ffff:10.0.0.2，应命中 10.0.0.0/8 的可信判断。
    expect(resolveSourceIp('::ffff:10.0.0.2', '203.0.113.7', TRUSTED)).toBe('203.0.113.7');
  });
});

describe('assertSourceAllowed（空白名单放行）', () => {
  // spec「来源网络限制」：可选白名单，「未配置时表示不限制来源」——与模型授权的空列表全拒相反。
  it('allows any source when the allowlist is empty（未配置 = 不限制）', () => {
    expect(() => assertSourceAllowed('203.0.113.5', [])).not.toThrow();
    expect(() => assertSourceAllowed('2001:db8::1', [])).not.toThrow();
  });
});

describe('assertSourceAllowed（IPv4 白名单）', () => {
  it('allows a source inside the configured CIDR（spec：10.20.0.0/16 场景）', () => {
    expect(() => assertSourceAllowed('10.20.3.4', ['10.20.0.0/16'])).not.toThrow();
  });

  it('allows a source equal to a plain-IP allowlist entry', () => {
    expect(() => assertSourceAllowed('192.168.1.1', ['192.168.1.1'])).not.toThrow();
  });

  it('rejects a source outside every allowlist entry with 403 source_ip_not_allowed', () => {
    expectSourceRejected(() => assertSourceAllowed('203.0.113.5', ['10.20.0.0/16']));
    // 10.20.0.2 在 /31（覆盖 10.20.0.0–10.20.0.1）与 192.168.0.0/16 之外。
    expectSourceRejected(() => assertSourceAllowed('10.20.0.2', ['10.20.0.0/31', '192.168.0.0/16']));
  });

  it('treats an IPv4 source as outside IPv6 entries and vice versa（类型不匹配拒绝，不抛内部错误）', () => {
    expectSourceRejected(() => assertSourceAllowed('203.0.113.5', ['2001:db8::/32']));
    expectSourceRejected(() => assertSourceAllowed('2001:db8::1', ['10.0.0.0/8']));
  });

  it('treats an IPv4-mapped source as its plain IPv4 form', () => {
    expect(() => assertSourceAllowed('::ffff:10.20.3.4', ['10.20.0.0/16'])).not.toThrow();
    expectSourceRejected(() => assertSourceAllowed('::ffff:203.0.113.5', ['10.20.0.0/16']));
  });
});

describe('assertSourceAllowed（IPv6 白名单）', () => {
  it('allows a source inside an IPv6 CIDR and rejects outside ones', () => {
    expect(() => assertSourceAllowed('2001:db8:aaaa::5', ['2001:db8:aaaa::/48'])).not.toThrow();
    expectSourceRejected(() => assertSourceAllowed('2001:db8:bbbb::5', ['2001:db8:aaaa::/48']));
  });
});

describe('assertSourceAllowed（防御性输入）', () => {
  it('denies when the source address itself is unparseable', () => {
    expectSourceRejected(() => assertSourceAllowed('not-an-ip', []));
    // 空白名单的「放行」以来源地址可解析为前提；非法地址按拒绝处理（fail closed）。
    expectSourceRejected(() => assertSourceAllowed('127.1', []));
  });

  it('ignores malformed allowlist entries instead of crashing（写入侧已校验，此处兜底）', () => {
    // 宽松形态的网段条目不能放行流量：跳过后等于没有命中的白名单。
    expectSourceRejected(() => assertSourceAllowed('127.0.0.1', ['127.1']));
    expectSourceRejected(() => assertSourceAllowed('127.0.0.1', ['0x7f.0.0.1']));
    expectSourceRejected(() => assertSourceAllowed('10.1.2.3', ['10.0.0.0/33']));
  });

  it('denies empty or missing source strings', () => {
    expectSourceRejected(() => assertSourceAllowed('', ['10.0.0.0/8']));
  });
});
