import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  ATTEMPT_ID_PREFIX,
  CORRELATION_ID_PATTERN,
  ONEAPI_REQUEST_ID_HEADER,
  REQUEST_ID_HEADER,
  attemptCorrelationSchema,
  attemptIdSchema,
  correlationIdSchema,
  isLegalCorrelationId,
} from '../src/correlation.js';

/**
 * 与 seat-router 已实现关联 ID 的一致性校验。
 *
 * 与错误码目录同法：只按文本读取 `services/seat-router/src/correlation.ts`，
 * 不 import 其代码；实现侧头名或字符约束变更会在这里直接暴露为失败。
 */

const SEAT_ROUTER_CORRELATION_PATH = fileURLToPath(
  new URL('../../../services/seat-router/src/correlation.ts', import.meta.url),
);

const implemented = readFileSync(SEAT_ROUTER_CORRELATION_PATH, 'utf8');

const VALID_UUID = '123e4567-e89b-42d3-a456-426614174000';

describe('关联 ID 约定与 seat-router 实现一致性', () => {
  it('请求头与响应头常量一致', () => {
    const requestIdHeader = implemented.match(/REQUEST_ID_HEADER = '([^']+)';/)?.[1];
    const oneapiHeader = implemented.match(/ONEAPI_REQUEST_ID_HEADER = '([^']+)';/)?.[1];
    expect(requestIdHeader).toBe(REQUEST_ID_HEADER);
    expect(oneapiHeader).toBe(ONEAPI_REQUEST_ID_HEADER);
  });

  it('关联 ID 字符约束与实现一致', () => {
    const implementedPattern = implemented.match(/CORRELATION_ID_PATTERN = \/(.+?)\/;/)?.[1];
    expect(implementedPattern).toBe(CORRELATION_ID_PATTERN.source);
  });
});

describe('correlation_id 校验', () => {
  it('接受 8-128 字符的合法值，拒绝过短、超长与非法字符', () => {
    expect(correlationIdSchema.safeParse('req_abc12345').success).toBe(true);
    expect(correlationIdSchema.safeParse('abcd-efg.h_i:j').success).toBe(true);
    expect(correlationIdSchema.safeParse('a'.repeat(128)).success).toBe(true);
    expect(correlationIdSchema.safeParse('abcdefg').success).toBe(false);
    expect(correlationIdSchema.safeParse('a'.repeat(129)).success).toBe(false);
    expect(correlationIdSchema.safeParse('abc def!').success).toBe(false);
  });

  it('isLegalCorrelationId 与 schema 同语义', () => {
    expect(isLegalCorrelationId('req_abc12345')).toBe(true);
    expect(isLegalCorrelationId(42)).toBe(false);
    expect(isLegalCorrelationId('abc')).toBe(false);
  });
});

describe('attempt_id 校验', () => {
  it(`接受 ${ATTEMPT_ID_PREFIX}<uuid> 形态，拒绝其他前缀与残缺 uuid`, () => {
    expect(attemptIdSchema.safeParse(`att_${VALID_UUID}`).success).toBe(true);
    expect(attemptIdSchema.safeParse(`req_${VALID_UUID}`).success).toBe(false);
    expect(attemptIdSchema.safeParse('att_short').success).toBe(false);
    expect(attemptIdSchema.safeParse(VALID_UUID).success).toBe(false);
  });
});

describe('单次尝试关联标识组', () => {
  it('完整关联组往返解析一致', () => {
    const input = {
      correlation_id: 'req_abc12345',
      attempt_id: `att_${VALID_UUID}`,
      new_api_request_id: 'req_abc12345',
    };
    expect(attemptCorrelationSchema.parse(input)).toEqual(input);
  });

  it('new_api_request_id 可省略，未知键被拒绝', () => {
    expect(
      attemptCorrelationSchema.safeParse({ correlation_id: 'req_abc12345', attempt_id: `att_${VALID_UUID}` })
        .success,
    ).toBe(true);
    expect(
      attemptCorrelationSchema.safeParse({
        correlation_id: 'req_abc12345',
        attempt_id: `att_${VALID_UUID}`,
        employee_email: 'a@b.com',
      }).success,
    ).toBe(false);
  });
});
