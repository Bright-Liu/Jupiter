import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';

import { CORRELATION_ID_PATTERN, correlationHook } from '@jupiter/admission';

/**
 * 关联 ID 约束与 onRequest 钩子（自 seat-router test/unit/correlation.test.ts 迁入；
 * 以本地最小 Fastify 实例驱动 correlationHook，不依赖 seat-router 的 buildApp）。
 */

const GENERATED_ID_PATTERN = /^req_[0-9a-f-]{36}$/;

async function inject(headers: Record<string, string> = {}, path = '/probe'): Promise<{
  statusCode: number;
  headers: Record<string, unknown>;
  body: Record<string, unknown>;
}> {
  const app = Fastify();
  app.addHook('onRequest', correlationHook);
  app.get('/probe', async (request) => ({ request_id: request.correlationId }));
  app.get('/reject', async () => {
    const error = new Error('rejected') as Error & { statusCode: number };
    error.statusCode = 401;
    throw error;
  });
  try {
    const response = await app.inject({ method: 'GET', url: path, headers });
    return { statusCode: response.statusCode, headers: response.headers, body: response.json() as Record<string, unknown> };
  } finally {
    await app.close();
  }
}

describe('correlation id pattern', () => {
  it('accepts ids made of letters, digits, dots, underscores, colons and hyphens (8-128 chars)', () => {
    expect(CORRELATION_ID_PATTERN.test('abcd1234')).toBe(true);
    expect(CORRELATION_ID_PATTERN.test('A9._:-Z9')).toBe(true);
    expect(CORRELATION_ID_PATTERN.test('a'.repeat(128))).toBe(true);
    expect(CORRELATION_ID_PATTERN.test('a'.repeat(127) + ' ')).toBe(false);
  });

  it('rejects ids outside the length bounds', () => {
    expect(CORRELATION_ID_PATTERN.test('a'.repeat(7))).toBe(false);
    expect(CORRELATION_ID_PATTERN.test('a'.repeat(129))).toBe(false);
  });

  it('rejects whitespace and other illegal characters', () => {
    expect(CORRELATION_ID_PATTERN.test('bad id!')).toBe(false);
    expect(CORRELATION_ID_PATTERN.test('id/with/slashes')).toBe(false);
  });
});

describe('correlation hook on success responses', () => {
  it('adopts a legal incoming X-Request-Id unchanged', async () => {
    const legalId = 'caller-a1.instance-2026:12.22_x';

    expect(CORRELATION_ID_PATTERN.test(legalId)).toBe(true);
    const response = await inject({ 'x-request-id': legalId });

    expect(response.statusCode).toBe(200);
    expect(response.headers['x-request-id']).toBe(legalId);
    expect(response.headers['x-oneapi-request-id']).toBe(legalId);
  });

  it('generates a req_<uuid> id when the header is absent', async () => {
    const response = await inject();

    expect(response.statusCode).toBe(200);
    const headerId = response.headers['x-request-id'];
    expect(headerId).toMatch(GENERATED_ID_PATTERN);
    expect(response.headers['x-oneapi-request-id']).toBe(headerId);
  });

  it('replaces an illegal id on the response while keeping both headers equal', async () => {
    for (const illegalId of ['short', 'bad id!', 'a'.repeat(129), 'id/with/slashes']) {
      const response = await inject({ 'x-request-id': illegalId });

      expect(response.statusCode).toBe(200);
      const headerId = response.headers['x-request-id'];
      expect(headerId).not.toBe(illegalId);
      expect(headerId).toMatch(GENERATED_ID_PATTERN);
      expect(response.headers['x-oneapi-request-id']).toBe(headerId);
    }
  });

  it('adopts ids at both length boundaries (8 and 128 chars)', async () => {
    const shortest = 'abcd1234';
    const longest = 'a'.repeat(128);

    const shortResponse = await inject({ 'x-request-id': shortest });
    expect(shortResponse.headers['x-request-id']).toBe(shortest);
    expect(shortResponse.headers['x-oneapi-request-id']).toBe(shortest);

    const longResponse = await inject({ 'x-request-id': longest });
    expect(longResponse.headers['x-request-id']).toBe(longest);
    expect(longResponse.headers['x-oneapi-request-id']).toBe(longest);
  });

  it('exposes the adopted id to route handlers via request.correlationId', async () => {
    const legalId = 'echo-legal-id-01';
    const response = await inject({ 'x-request-id': legalId });

    expect(response.statusCode).toBe(200);
    expect(response.body.request_id).toBe(legalId);
    expect(response.headers['x-request-id']).toBe(legalId);
  });
});

describe('correlation hook on error responses', () => {
  it('keeps both headers on a rejection raised after the hook ran', async () => {
    const legalId = 'rejected-req-001';

    const response = await inject({ 'x-request-id': legalId }, '/reject');

    expect(response.statusCode).toBe(401);
    expect(response.headers['x-request-id']).toBe(legalId);
    expect(response.headers['x-oneapi-request-id']).toBe(legalId);
  });

  it('generates and returns an id when the incoming header is illegal on an error path', async () => {
    const response = await inject({ 'x-request-id': '###' }, '/reject');

    expect(response.statusCode).toBe(401);
    const headerId = response.headers['x-request-id'];
    expect(headerId).toMatch(GENERATED_ID_PATTERN);
    expect(response.headers['x-oneapi-request-id']).toBe(headerId);
  });
});
