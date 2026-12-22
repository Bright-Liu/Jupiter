import { describe, expect, it } from 'vitest';

import { ConfigError, loadConfig } from '../../src/config.js';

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

    expect(error.message).toContain('GE_PROJECT_ID');
    expect(error.message).toContain('GE_APP_ID');
    // message 只含变量名清单，不允许出现 NAME=value 形式的值回显。
    expect(error.message).not.toMatch(/=/);
  });

  it('never includes variable values in the error message', () => {
    const error = expectConfigError({
      GE_PROJECT_ID: 'proj',
      GE_APP_ID: 'engine',
      GE_BEARER_TOKEN: 'tok',
      GE_MODEL_MAP: '{not-json',
    });

    expect(error.message).toContain('GE_MODEL_MAP');
    expect(error.message).not.toContain('tok');
    expect(error.message).not.toContain('{not-json');
    expect(error.message).not.toMatch(/=/);
  });

  it('parses the minimal environment with documented defaults', () => {
    const config = loadConfig({
      GE_PROJECT_ID: 'proj',
      GE_APP_ID: 'engine',
      GE_BEARER_TOKEN: 'tok',
    });

    expect(config.projectId).toBe('proj');
    expect(config.appId).toBe('engine');
    expect(config.bearerToken).toBe('tok');
    expect(config.location).toBe('global');
    expect(config.assistantId).toBe('default_assistant');
    expect(config.upstreamTimeoutMs).toBe(300000);
    expect(config.maxRetries).toBe(1);
    expect(config.port).toBe(3000);
    expect(config.modelMap).toEqual({ 'ge-streamassist': '' });
  });

  it('applies every optional override individually', () => {
    const config = loadConfig({
      GE_PROJECT_ID: 'proj',
      GE_APP_ID: 'engine',
      GE_LOCATION: 'us',
      GE_ASSISTANT_ID: 'asst_x',
      GE_UPSTREAM_TIMEOUT_MS: '1000',
      GE_MAX_RETRIES: '0',
      GE_MODEL_MAP: '{"ge-x":""}',
      PORT: '8080',
    });

    expect(config.location).toBe('us');
    expect(config.assistantId).toBe('asst_x');
    expect(config.upstreamTimeoutMs).toBe(1000);
    expect(config.maxRetries).toBe(0);
    expect(config.modelMap).toEqual({ 'ge-x': '' });
    expect(config.port).toBe(8080);
  });

  it('rejects a GE_MODEL_MAP that is not valid JSON', () => {
    const error = expectConfigError({
      GE_PROJECT_ID: 'proj',
      GE_APP_ID: 'engine',
      GE_MODEL_MAP: '{not-json',
    });

    expect(error.message).toContain('GE_MODEL_MAP');
  });
});
