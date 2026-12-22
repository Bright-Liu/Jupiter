/**
 * redactText 单元测试（Task 2 Step 4）。
 *
 * 断言口径来自 task-2-brief.md：
 * - Authorization: Bearer <t>、独立 Bearer <t>、ya29.、sk-[A-Za-z0-9]{16,}、
 *   X-Goog-User-Project: <v> 命中即整段替换为 [REDACTED]；
 * - 普通文本原样保留，多行文本逐行处理。
 */
import { describe, expect, it } from 'vitest';

import { redactText } from '../../src/redact.js';

describe('redactText', () => {
  it('Authorization: Bearer 令牌被替换，行内其余内容保留', () => {
    const out = redactText('Authorization: Bearer ya29.abc secret');

    expect(out).not.toContain('ya29.abc');
    expect(out).toContain('secret');
    expect(out).toContain('[REDACTED]');
  });

  it('独立 Bearer 令牌被替换', () => {
    const out = redactText('upstream rejected Bearer abc123');

    expect(out).not.toContain('abc123');
    expect(out).toContain('[REDACTED]');
  });

  it('裸 ya29. Google 令牌被替换', () => {
    const out = redactText('token ya29.aBcD1234_x expired');

    expect(out).not.toContain('ya29.aBcD1234_x');
    expect(out).toContain('[REDACTED]');
    expect(out).toContain('expired');
  });

  it('sk- 开头 16 位以上字母数字的 API Key 被替换', () => {
    const out = redactText('key sk-abcdefghij1234567890 used');

    expect(out).not.toContain('sk-abcdefghij1234567890');
    expect(out).toContain('[REDACTED]');
  });

  it('sk- 后不足 16 位不替换，避免误伤普通词句', () => {
    const text = 'task-id sk-short is not a key';

    expect(redactText(text)).toBe(text);
  });

  it('X-Goog-User-Project 项目号被替换', () => {
    const out = redactText('X-Goog-User-Project: my-gcp-proj quota');

    expect(out).not.toContain('my-gcp-proj');
    expect(out).toContain('[REDACTED]');
    expect(out).toContain('quota');
  });

  it('普通文本原样保留', () => {
    const text = 'upstream streamAssist returned 500 for session s-1';

    expect(redactText(text)).toBe(text);
  });

  it('多行文本逐行处理，换行位置保持原样', () => {
    const out = redactText('line1 Authorization: Bearer tok1\nline2 Bearer tok2\nline3 ok');

    const lines = out.split('\n');
    expect(lines).toHaveLength(3);
    expect(lines[0]).not.toContain('tok1');
    expect(lines[0]).toContain('[REDACTED]');
    expect(lines[0]).toContain('line1');
    expect(lines[1]).not.toContain('tok2');
    expect(lines[1]).toContain('[REDACTED]');
    expect(lines[2]).toBe('line3 ok');
  });

  it('同一行命中多个模式时全部替换', () => {
    const out = redactText('Authorization: Bearer aaa111 and sk-abcdefghij1234567890');

    expect(out).not.toContain('aaa111');
    expect(out).not.toContain('sk-abcdefghij1234567890');
    expect(out.match(/\[REDACTED\]/g)).toHaveLength(2);
  });

  it('空字符串原样返回', () => {
    expect(redactText('')).toBe('');
  });
});
