import { describe, expect, it } from 'vitest';

import { ConfigError, loadConfig } from '../../src/config.js';

const VALID_MINIMAL_ENV: NodeJS.ProcessEnv = {
  DATABASE_URL: 'postgres://platform:db-secret@db.example:5432/platform',
  REDIS_URL: 'redis://cache.example:6379/0',
  ADMIN_TOKENS: 'admin-tok-1,admin-tok-2',
};

function expectConfigError(env: NodeJS.ProcessEnv): ConfigError {
  try {
    loadConfig(env);
  } catch (error) {
    if (error instanceof ConfigError) return error;
    throw new Error(`expected ConfigError, got: ${String(error)}`);
  }
  throw new Error('expected loadConfig to throw ConfigError');
}

describe('loadConfig', () => {
  it('rejects an empty environment and lists only the missing variable names', () => {
    const error = expectConfigError({});

    for (const name of ['DATABASE_URL', 'REDIS_URL', 'ADMIN_TOKENS', 'OPS_TOKENS']) {
      expect(error.message).toContain(name);
    }
  });

  it('never includes variable values in the error message', () => {
    const error = expectConfigError({
      DATABASE_URL: 'postgres://platform:super-secret-db-pw@db.internal:5432/platform',
      REDIS_URL: 'redis://:super-secret-redis-pw@cache.internal:6379/0',
    });

    expect(error.message).toContain('ADMIN_TOKENS');
    expect(error.message).toContain('OPS_TOKENS');
    expect(error.message).not.toContain('super-secret-db-pw');
    expect(error.message).not.toContain('super-secret-redis-pw');
    expect(error.message).not.toContain('postgres://');
    expect(error.message).not.toContain('redis://');
  });

  it('reports an invalid PORT by name without echoing the bad value', () => {
    const error = expectConfigError({ ...VALID_MINIMAL_ENV, PORT: 'not-a-number' });

    expect(error.message).toContain('PORT');
    expect(error.message).not.toContain('not-a-number');
  });

  it('treats blank ADMIN_TOKENS and OPS_TOKENS as missing', () => {
    const error = expectConfigError({ ...VALID_MINIMAL_ENV, ADMIN_TOKENS: ' , ', OPS_TOKENS: '' });

    expect(error.message).toContain('ADMIN_TOKENS');
    expect(error.message).toContain('OPS_TOKENS');
  });

  it('accepts an environment where only OPS_TOKENS is provided', () => {
    const config = loadConfig({ ...VALID_MINIMAL_ENV, ADMIN_TOKENS: '', OPS_TOKENS: 'ops-tok-1' });

    expect(config.adminTokens).toEqual([]);
    expect(config.opsTokens).toEqual(['ops-tok-1']);
  });

  it('parses the minimal environment with documented defaults', () => {
    const config = loadConfig(VALID_MINIMAL_ENV);

    expect(config.databaseUrl).toBe(VALID_MINIMAL_ENV.DATABASE_URL);
    expect(config.redisUrl).toBe(VALID_MINIMAL_ENV.REDIS_URL);
    expect(config.adminTokens).toEqual(['admin-tok-1', 'admin-tok-2']);
    expect(config.opsTokens).toEqual([]);
    expect(config.port).toBe(3000);
    expect(config.trustedProxyCidrs).toEqual([]);
    expect(config.nodeEnv).toBeUndefined();
  });

  it('trims list entries and parses optional overrides', () => {
    const config = loadConfig({
      ...VALID_MINIMAL_ENV,
      TRUSTED_PROXY_CIDRS: ' 10.0.0.0/8 , 192.168.0.0/16 ,',
      PORT: '8080',
      NODE_ENV: 'production',
    });

    expect(config.trustedProxyCidrs).toEqual(['10.0.0.0/8', '192.168.0.0/16']);
    expect(config.port).toBe(8080);
    expect(config.nodeEnv).toBe('production');
  });

  it('parses SLOT_CAPACITY_PODS into a pod-to-slots map and defaults to an empty map', () => {
    const configured = loadConfig({ ...VALID_MINIMAL_ENV, SLOT_CAPACITY_PODS: ' pod-a:4 , pod-b:4 ' });

    expect(configured.slotCapacityPods).toEqual({ 'pod-a': 4, 'pod-b': 4 });

    const unset = loadConfig(VALID_MINIMAL_ENV);
    expect(unset.slotCapacityPods).toEqual({});
  });

  it('rejects malformed SLOT_CAPACITY_PODS values by name without echoing them', () => {
    for (const badValue of [
      'pod-a',
      'pod-a:0',
      'pod-a:abc',
      'pod-a:-1',
      'POD_A:4',
      ':4',
      'pod-a:4,pod-a:8',
      'pod-a:4,bad:id',
    ]) {
      const error = expectConfigError({ ...VALID_MINIMAL_ENV, SLOT_CAPACITY_PODS: badValue });

      expect(error.message, badValue).toContain('SLOT_CAPACITY_PODS');
      expect(error.message, badValue).not.toContain(badValue);
    }
  });
});
