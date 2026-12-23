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

  // 以下四组来自阶段一加固报告 a 项（task-10-brief Step 1）：
  // Google API Key、PEM 私钥块、OAuth refresh_token 赋值形、资源名内数字项目号。
  it('Google API Key（AIza 前缀 30 位以上）被替换', () => {
    const apiKey = 'AIzaSyA1234567890abcdefghijklmnopqrstuv';
    // 前置自检：夹具确实落在目标模式形态内，防止断言恒真。
    expect(apiKey).toMatch(/^AIza[0-9A-Za-z_-]{30,}$/);

    const out = redactText(`call failed with key ${apiKey} retrying`);

    expect(out).not.toContain(apiKey);
    expect(out).toContain('[REDACTED]');
    expect(out).toContain('retrying');
  });

  it('AIza 后不足 30 位不替换，避免误伤普通词句', () => {
    const text = 'prefix AIzaShortTail is not a key';

    expect(redactText(text)).toBe(text);
  });

  it('PEM 私钥块整段替换：BEGIN 到 END 含中间多行', () => {
    const pem = [
      '-----BEGIN PRIVATE KEY-----',
      'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7',
      'second line of base64 body',
      '-----END PRIVATE KEY-----',
    ].join('\n');
    const out = redactText(`client_cert:\n${pem}\nafter line`);

    expect(out).not.toContain('PRIVATE KEY');
    expect(out).not.toContain('MIIEvQ');
    expect(out).not.toContain('second line');
    expect(out).toContain('[REDACTED]');
    expect(out).toContain('client_cert:');
    expect(out).toContain('after line');
  });

  it('PEM 块只有 BEGIN 没有 END 时不整段吞并后续文本', () => {
    const out = redactText('-----BEGIN PRIVATE KEY-----\nkeep me visible');

    expect(out).toContain('keep me visible');
  });

  it('OAuth refresh_token 赋值形被替换：表单 = 与 JSON 冒号两种写法', () => {
    const formOut = redactText('POST body refresh_token=1//0abcdefghij-123 grant_type=x');
    expect(formOut).not.toContain('1//0abcdefghij-123');
    expect(formOut).toContain('[REDACTED]');
    expect(formOut).toContain('grant_type=x');

    const jsonOut = redactText('{"refresh_token": "1//0zzYwX-v9876543210", "scope": "email"}');
    expect(jsonOut).not.toContain('1//0zzYwX-v9876543210');
    expect(jsonOut).toContain('[REDACTED]');
    expect(jsonOut).toContain('"scope"');
  });

  it('refresh_token 出现但无赋值时不替换', () => {
    const text = 'missing refresh_token in response';

    expect(redactText(text)).toBe(text);
  });

  it('资源名内数字项目号 projects/<digits> 被替换', () => {
    const out = redactText(
      'resource //discoveryengine.googleapis.com/projects/123456789/locations/global denied',
    );

    expect(out).not.toContain('123456789');
    expect(out).toContain('[REDACTED]');
    expect(out).toContain('/locations/global');
  });

  it('projects/ 后非纯数字（如 proj-1）不替换', () => {
    const text = 'session projects/proj-1/sessions/s1 kept';

    expect(redactText(text)).toBe(text);
  });
});
