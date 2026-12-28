import { describe, expect, it } from 'vitest';

import { formatLocalClock, formatLocalDateTime } from './time-format.js';

/**
 * 统一时间格式化单测（task 3.3）：注入固定 timeZone 断言偏移，
 * 不依赖运行机器的系统时区；测试不断言旧的 UTC 切片字面量。
 */

describe('formatLocalClock（HH:mm:ss）', () => {
  it('UTC 时区：22:02:11Z 原样输出', () => {
    expect(formatLocalClock('2026-12-28T22:02:11Z', 'UTC')).toBe('22:02:11');
  });

  it('Asia/Shanghai：UTC+8 偏移', () => {
    expect(formatLocalClock('2026-12-28T14:02:11Z', 'Asia/Shanghai')).toBe('22:02:11');
  });

  it('America/Los_Angeles：UTC-8（标准时）偏移并跨日', () => {
    expect(formatLocalClock('2026-12-28T14:02:11Z', 'America/Los_Angeles')).toBe('06:02:11');
    expect(formatLocalClock('2026-12-28T06:02:11Z', 'America/Los_Angeles')).toBe('22:02:11');
  });

  it('夏令时区间按当地偏移（洛杉矶 PDT=UTC-7）', () => {
    expect(formatLocalClock('2026-07-15T14:02:11Z', 'America/Los_Angeles')).toBe('07:02:11');
  });

  it('无效 ISO 回退原字符串，不抛错', () => {
    expect(formatLocalClock('not-a-date', 'UTC')).toBe('not-a-date');
    expect(formatLocalClock('', 'UTC')).toBe('');
  });
});

describe('formatLocalDateTime（YY-MM-DD HH:mm）', () => {
  it('Asia/Shanghai：日期随偏移跨日', () => {
    expect(formatLocalDateTime('2026-12-28T17:30:00Z', 'Asia/Shanghai')).toBe('26-12-29 01:30');
  });

  it('UTC 时区：日期时间原样（两位年）', () => {
    expect(formatLocalDateTime('2026-12-28T17:30:00Z', 'UTC')).toBe('26-12-28 17:30');
  });

  it('America/Los_Angeles：日期随偏移回退一天', () => {
    expect(formatLocalDateTime('2026-12-28T02:30:00Z', 'America/Los_Angeles')).toBe('26-12-27 18:30');
  });

  it('无效 ISO 回退原字符串', () => {
    expect(formatLocalDateTime('2026-13-99T99:99:99Z', 'UTC')).toBe('2026-13-99T99:99:99Z');
  });

  it('非法 timeZone 回退原字符串而非抛错', () => {
    expect(formatLocalDateTime('2026-12-28T17:30:00Z', 'Mars/Olympus')).toBe('2026-12-28T17:30:00Z');
  });
});
