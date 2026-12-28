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

/** GE_* 最小合法环境；准入相关变量由各用例按需补充。 */
const baseEnv: NodeJS.ProcessEnv = {
  GE_PROJECT_ID: 'proj',
  GE_APP_ID: 'engine',
};

describe('loadConfig', () => {
  it('rejects an empty environment and lists only the missing variable names', () => {
    const error = expectConfigError({});

    expect(error.message).toContain('GE_PROJECT_ID');
    expect(error.message).toContain('GE_APP_ID');
    // 准入连接串为必填：缺失时与 GE_* 一起出现在变量名清单里。
    expect(error.message).toContain('ADAPTER_DATABASE_URL');
    expect(error.message).toContain('ADAPTER_REDIS_URL');
    // message 只含变量名清单，不允许出现 NAME=value 形式的值回显。
    expect(error.message).not.toMatch(/=/);
  });

  it('never includes variable values in the error message', () => {
    const error = expectConfigError({
      ...baseEnv,
      GE_BEARER_TOKEN: 'tok',
      GE_MODEL_MAP: '{not-json',
      ADAPTER_DATABASE_URL: 'postgres://db/control-plane',
      ADAPTER_REDIS_URL: 'redis://cache:6379',
    });

    expect(error.message).toContain('GE_MODEL_MAP');
    expect(error.message).not.toContain('tok');
    expect(error.message).not.toContain('{not-json');
    expect(error.message).not.toMatch(/=/);
  });

  it('parses the minimal environment with documented defaults', () => {
    const config = loadConfig({
      ...baseEnv,
      GE_BEARER_TOKEN: 'tok',
      ADAPTER_DATABASE_URL: 'postgres://db/control-plane',
      ADAPTER_REDIS_URL: 'redis://cache:6379',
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
    expect(config.databaseUrl).toBe('postgres://db/control-plane');
    expect(config.redisUrl).toBe('redis://cache:6379');
    // 未配置可信代理时为空数组：直连地址即来源。
    expect(config.trustedProxyCidrs).toEqual([]);
    // 缺省严格模式：不支持的请求参数出现即拒绝。
    expect(config.dropUnsupportedParams).toBe(false);
    // 入站超时缺省（tasks 4.3）：连接级 10s、请求接收 120s。
    expect(config.httpConnectionTimeoutMs).toBe(10_000);
    expect(config.httpRequestTimeoutMs).toBe(120_000);
  });

  it('applies every optional override individually', () => {
    const config = loadConfig({
      ...baseEnv,
      GE_LOCATION: 'us',
      GE_ASSISTANT_ID: 'asst_x',
      GE_UPSTREAM_TIMEOUT_MS: '1000',
      GE_MAX_RETRIES: '0',
      GE_MODEL_MAP: '{"ge-x":""}',
      PORT: '8080',
      ADAPTER_DATABASE_URL: 'postgres://db/control-plane',
      ADAPTER_REDIS_URL: 'redis://cache:6379',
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
      ...baseEnv,
      GE_MODEL_MAP: '{not-json',
      ADAPTER_DATABASE_URL: 'postgres://db/control-plane',
      ADAPTER_REDIS_URL: 'redis://cache:6379',
    });

    expect(error.message).toContain('GE_MODEL_MAP');
  });
});

describe('loadConfig admission variables', () => {
  it('rejects a blank ADAPTER_DATABASE_URL', () => {
    const error = expectConfigError({
      ...baseEnv,
      ADAPTER_DATABASE_URL: '   ',
      ADAPTER_REDIS_URL: 'redis://cache:6379',
    });

    expect(error.message).toContain('ADAPTER_DATABASE_URL');
    expect(error.message).not.toContain('postgres://');
  });

  it('rejects a missing ADAPTER_REDIS_URL', () => {
    const error = expectConfigError({
      ...baseEnv,
      ADAPTER_DATABASE_URL: 'postgres://db/control-plane',
    });

    expect(error.message).toContain('ADAPTER_REDIS_URL');
  });

  it('splits ADAPTER_TRUSTED_PROXY_CIDRS on commas and trims whitespace around entries', () => {
    const config = loadConfig({
      ...baseEnv,
      ADAPTER_DATABASE_URL: 'postgres://db/control-plane',
      ADAPTER_REDIS_URL: 'redis://cache:6379',
      ADAPTER_TRUSTED_PROXY_CIDRS: ' 10.0.0.0/8 , 192.168.1.0/24,, ,',
    });

    // 空项与纯空白项丢弃，合法条目保留并修剪。
    expect(config.trustedProxyCidrs).toEqual(['10.0.0.0/8', '192.168.1.0/24']);
  });

  it('treats an empty ADAPTER_TRUSTED_PROXY_CIDRS as no trusted proxy', () => {
    const config = loadConfig({
      ...baseEnv,
      ADAPTER_DATABASE_URL: 'postgres://db/control-plane',
      ADAPTER_REDIS_URL: 'redis://cache:6379',
      ADAPTER_TRUSTED_PROXY_CIDRS: '',
    });

    expect(config.trustedProxyCidrs).toEqual([]);
  });
});

describe('loadConfig ADAPTER_DROP_UNSUPPORTED_PARAMS', () => {
  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    ADAPTER_DATABASE_URL: 'postgres://db/control-plane',
    ADAPTER_REDIS_URL: 'redis://cache/0',
  };

  it('只接受 true 与 false，其他取值按非法变量名报错', () => {
    expect(loadConfig({ ...env, ADAPTER_DROP_UNSUPPORTED_PARAMS: 'true' }).dropUnsupportedParams).toBe(true);
    expect(loadConfig({ ...env, ADAPTER_DROP_UNSUPPORTED_PARAMS: 'false' }).dropUnsupportedParams).toBe(false);

    const error = expectConfigError({ ...env, ADAPTER_DROP_UNSUPPORTED_PARAMS: 'yes' });
    expect(error.message).toContain('ADAPTER_DROP_UNSUPPORTED_PARAMS');
  });
});

describe('loadConfig LEDGER_*（tasks 2.4 台账生产端）', () => {
  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    ADAPTER_DATABASE_URL: 'postgres://db/control-plane',
    ADAPTER_REDIS_URL: 'redis://cache:6379',
  };

  it('缺省：ledgerUrl/ledgerWriterToken 为 null，ledgerEnabled 为 true', () => {
    const config = loadConfig(env);

    expect(config.ledgerUrl).toBeNull();
    expect(config.ledgerWriterToken).toBeNull();
    // 缺省启用：URL 存在即上报，由 writer 对 endpoint 缺省自降级。
    expect(config.ledgerEnabled).toBe(true);
  });

  it('显式配置：URL 与令牌修剪后透传，LEDGER_ENABLED=true 合法', () => {
    const config = loadConfig({
      ...env,
      LEDGER_URL: ' http://seat-ledger:3100 ',
      LEDGER_WRITER_TOKEN: 'ledger-writer-token',
      LEDGER_ENABLED: 'true',
    });

    expect(config.ledgerUrl).toBe('http://seat-ledger:3100');
    expect(config.ledgerWriterToken).toBe('ledger-writer-token');
    expect(config.ledgerEnabled).toBe(true);
  });

  it('LEDGER_ENABLED=false 是回滚开关：字段保留但开关硬关', () => {
    const config = loadConfig({
      ...env,
      LEDGER_URL: 'http://seat-ledger:3100',
      LEDGER_WRITER_TOKEN: 'ledger-writer-token',
      LEDGER_ENABLED: 'false',
    });

    expect(config.ledgerUrl).not.toBeNull();
    expect(config.ledgerEnabled).toBe(false);
  });

  it('LEDGER_ENABLED 只接受 true/false，其他取值按非法变量名报错', () => {
    const error = expectConfigError({ ...env, LEDGER_ENABLED: 'yes' });
    expect(error.message).toContain('LEDGER_ENABLED');
    expect(error.message).not.toContain('yes');
  });

  it('错误消息不回显令牌值', () => {
    const error = expectConfigError({
      ...env,
      LEDGER_WRITER_TOKEN: '   ',
    });
    expect(error.message).toContain('LEDGER_WRITER_TOKEN');
    expect(error.message).not.toContain('ledger-writer-token');
  });
});

describe('loadConfig ADAPTER_HTTP_*_TIMEOUT_MS（tasks 4.3 入站超时）', () => {
  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    ADAPTER_DATABASE_URL: 'postgres://db/control-plane',
    ADAPTER_REDIS_URL: 'redis://cache:6379',
  };

  it('显式配置：两个毫秒值经 z.coerce 数字化透传', () => {
    const config = loadConfig({
      ...env,
      ADAPTER_HTTP_CONNECTION_TIMEOUT_MS: '5000',
      ADAPTER_HTTP_REQUEST_TIMEOUT_MS: '300000',
    });

    expect(config.httpConnectionTimeoutMs).toBe(5000);
    expect(config.httpRequestTimeoutMs).toBe(300000);
  });

  it('非法取值（负数/非整数/非数字）按变量名报错，不回显值', () => {
    for (const [name, value] of [
      ['ADAPTER_HTTP_CONNECTION_TIMEOUT_MS', '-1'],
      ['ADAPTER_HTTP_CONNECTION_TIMEOUT_MS', '10.5'],
      ['ADAPTER_HTTP_CONNECTION_TIMEOUT_MS', 'soon'],
      ['ADAPTER_HTTP_REQUEST_TIMEOUT_MS', '0'],
      ['ADAPTER_HTTP_REQUEST_TIMEOUT_MS', 'abc'],
    ] as const) {
      const error = expectConfigError({ ...env, [name]: value });
      expect(error.message).toContain(name);
      expect(error.message).not.toContain(String(value));
    }
  });
});

describe('loadConfig upstream URL component whitelist', () => {
  /** 准入连接串齐全、只按用例改写 GE_* 组件的环境。 */
  function envWith(overrides: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    return {
      GE_PROJECT_ID: 'proj',
      GE_APP_ID: 'engine',
      ADAPTER_DATABASE_URL: 'postgres://db/control-plane',
      ADAPTER_REDIS_URL: 'redis://cache:6379',
      ...overrides,
    };
  }

  it('rejects a GE_PROJECT_ID with characters outside [A-Za-z0-9._-]', () => {
    const error = expectConfigError(envWith({ GE_PROJECT_ID: 'proj/../etc' }));

    expect(error.message).toContain('GE_PROJECT_ID');
    // 只点名变量，不回显非法值。
    expect(error.message).not.toContain('proj/../etc');
    expect(error.message).not.toMatch(/=/);
  });

  it('rejects any of the four components longer than 64 characters', () => {
    const error = expectConfigError(
      envWith({ GE_ASSISTANT_ID: 'a'.repeat(65), GE_LOCATION: 'us' }),
    );

    expect(error.message).toContain('GE_ASSISTANT_ID');
  });

  it('lists every offending variable when several components are illegal', () => {
    const error = expectConfigError(
      envWith({ GE_PROJECT_ID: 'bad project', GE_LOCATION: 'us west' }),
    );

    expect(error.message).toContain('GE_PROJECT_ID');
    expect(error.message).toContain('GE_LOCATION');
    // 合法组件的变量名不出现。
    expect(error.message).not.toContain('GE_APP_ID');
  });

  it("accepts letters digits dot hyphen underscore ('proj'/'engine'/'us'/'asst_x')", () => {
    const config = loadConfig(
      envWith({
        GE_PROJECT_ID: 'proj',
        GE_APP_ID: 'engine',
        GE_LOCATION: 'us',
        GE_ASSISTANT_ID: 'asst_x',
      }),
    );

    expect(config.projectId).toBe('proj');
    expect(config.appId).toBe('engine');
    expect(config.location).toBe('us');
    expect(config.assistantId).toBe('asst_x');
  });

  it('accepts a 64-character component (upper bound inclusive)', () => {
    const config = loadConfig(envWith({ GE_ASSISTANT_ID: 'a'.repeat(64) }));

    expect(config.assistantId).toBe('a'.repeat(64));
  });
});
