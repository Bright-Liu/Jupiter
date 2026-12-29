import { describe, expect, it } from 'vitest';

import { ConfigError, loadConfig, resolveToolSimulationMode } from '../../src/config.js';
import type { AdapterConfig, ToolSimulationConfig } from '../../src/config.js';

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
    // query.text 截断上限缺省 16KB（add-query-text-truncation）。
    expect(config.queryTextMaxBytes).toBe(16_384);
  });

  it('honors ADAPTER_QUERY_TEXT_MAX_BYTES=0 as explicit disable', () => {
    const config = loadConfig({
      ...baseEnv,
      ADAPTER_QUERY_TEXT_MAX_BYTES: '0',
      ADAPTER_DATABASE_URL: 'postgres://db/control-plane',
      ADAPTER_REDIS_URL: 'redis://cache:6379',
    });

    expect(config.queryTextMaxBytes).toBe(0);
  });

  it('rejects a negative ADAPTER_QUERY_TEXT_MAX_BYTES', () => {
    const error = expectConfigError({
      ...baseEnv,
      ADAPTER_QUERY_TEXT_MAX_BYTES: '-1',
      ADAPTER_DATABASE_URL: 'postgres://db/control-plane',
      ADAPTER_REDIS_URL: 'redis://cache:6379',
    });

    expect(error.message).toContain('ADAPTER_QUERY_TEXT_MAX_BYTES');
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

/** 工具模拟模式解析用的基础配置：不带 toolSimulation 字段（安全缺省态）。 */
function baseAdapterConfig(): AdapterConfig {
  return {
    port: 0,
    projectId: 'proj',
    location: 'global',
    appId: 'app',
    assistantId: 'default_assistant',
    upstreamTimeoutMs: 300000,
    maxRetries: 1,
    modelMap: {},
    bearerToken: null,
    databaseUrl: 'postgres://db/control-plane',
    redisUrl: 'redis://cache:6379',
    trustedProxyCidrs: [],
    dropUnsupportedParams: false,
  };
}

/** 带工具模拟配置的配置：缺省开启但名单为空（disabled 态），按用例覆盖字段。 */
function simConfig(overrides: Partial<ToolSimulationConfig> = {}): AdapterConfig {
  return {
    ...baseAdapterConfig(),
    toolSimulation: {
      enabled: true,
      callers: [],
      maxTools: 64,
      maxSchemaBytes: 32768,
      nameLogAllowlist: [],
      ...overrides,
    },
  };
}

describe('resolveToolSimulationMode（工具模拟灰度模式解析）', () => {
  it('config 未携带 toolSimulation 字段时恒 disabled（手工构造配置的安全缺省）', () => {
    expect(resolveToolSimulationMode(baseAdapterConfig(), 'dsh-agent')).toBe('disabled');
  });

  it('enabled=false 时恒 disabled（即使名单为 *）', () => {
    const config = simConfig({ enabled: false, callers: ['*'] });

    expect(resolveToolSimulationMode(config, 'dsh-agent')).toBe('disabled');
  });

  it('callers 名单为空时恒 disabled（无人命中）', () => {
    expect(resolveToolSimulationMode(simConfig(), 'dsh-agent')).toBe('disabled');
  });

  it("callers 含 '*' 时任意 caller 均为 simulated", () => {
    const config = simConfig({ callers: ['*'] });

    expect(resolveToolSimulationMode(config, 'any-caller')).toBe('simulated');
  });

  it('callers 精确命中 caller_id 时 simulated', () => {
    const config = simConfig({ callers: ['other-agent', 'dsh-agent'] });

    expect(resolveToolSimulationMode(config, 'dsh-agent')).toBe('simulated');
  });

  it('callers 不含该 caller_id 时 disabled', () => {
    const config = simConfig({ callers: ['other-agent'] });

    expect(resolveToolSimulationMode(config, 'dsh-agent')).toBe('disabled');
  });

  it('callerId 为 undefined 时恒 disabled（即使名单为 *）', () => {
    const config = simConfig({ callers: ['*'] });

    expect(resolveToolSimulationMode(config, undefined)).toBe('disabled');
  });
});

describe('loadConfig 工具模拟环境变量（ADAPTER_TOOL_SIM_*）', () => {
  /** 准入连接串齐全的基础环境，各用例按需追加 ADAPTER_TOOL_SIM_* 变量。 */
  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    ADAPTER_DATABASE_URL: 'postgres://db/control-plane',
    ADAPTER_REDIS_URL: 'redis://cache:6379',
  };

  it('五个变量全部缺省时产物恒携带 toolSimulation 字段且为安全缺省值', () => {
    const config = loadConfig(env);

    expect(config.toolSimulation).toEqual({
      enabled: false,
      callers: [],
      maxTools: 64,
      maxSchemaBytes: 32768,
      nameLogAllowlist: [],
    });
  });

  it('ADAPTER_TOOL_SIMULATION_ENABLED 只认字面量 true：true 开启，false 与缺省均为关闭', () => {
    expect(loadConfig({ ...env, ADAPTER_TOOL_SIMULATION_ENABLED: 'true' }).toolSimulation?.enabled).toBe(true);
    expect(loadConfig({ ...env, ADAPTER_TOOL_SIMULATION_ENABLED: 'false' }).toolSimulation?.enabled).toBe(false);
  });

  it('ADAPTER_TOOL_SIMULATION_ENABLED 出现其他取值时按非法变量名报错', () => {
    const error = expectConfigError({ ...env, ADAPTER_TOOL_SIMULATION_ENABLED: 'yes' });

    expect(error.message).toContain('ADAPTER_TOOL_SIMULATION_ENABLED');
  });

  it("ADAPTER_TOOL_SIMULATION_CALLERS 逗号解析：逐项 trim、空项丢弃（'a, b,,c' → ['a','b','c']）", () => {
    const config = loadConfig({ ...env, ADAPTER_TOOL_SIMULATION_CALLERS: 'a, b,,c' });

    expect(config.toolSimulation?.callers).toEqual(['a', 'b', 'c']);
  });

  it("ADAPTER_TOOL_SIMULATION_CALLERS 的 '*' 原样保留，'*' 语义留给模式解析处理", () => {
    const config = loadConfig({ ...env, ADAPTER_TOOL_SIMULATION_CALLERS: ' * ' });

    expect(config.toolSimulation?.callers).toEqual(['*']);
  });

  it('ADAPTER_TOOL_SIM_MAX_TOOLS / MAX_SCHEMA_BYTES 按十进制字符串数值化产出（z.coerce）', () => {
    const config = loadConfig({
      ...env,
      ADAPTER_TOOL_SIM_MAX_TOOLS: '16',
      ADAPTER_TOOL_SIM_MAX_SCHEMA_BYTES: '1024',
    });

    expect(config.toolSimulation?.maxTools).toBe(16);
    expect(config.toolSimulation?.maxSchemaBytes).toBe(1024);
  });

  it('ADAPTER_TOOL_SIM_MAX_TOOLS 取 0、负数、小数或非数字时 ConfigError 点名该变量', () => {
    for (const bad of ['0', '-1', '1.5', 'abc']) {
      const error = expectConfigError({ ...env, ADAPTER_TOOL_SIM_MAX_TOOLS: bad });

      expect(error.message).toContain('ADAPTER_TOOL_SIM_MAX_TOOLS');
    }
  });

  it('ADAPTER_TOOL_SIM_MAX_SCHEMA_BYTES 取 0、负数、小数或非数字时 ConfigError 点名该变量', () => {
    for (const bad of ['0', '-1', '1.5', 'abc']) {
      const error = expectConfigError({ ...env, ADAPTER_TOOL_SIM_MAX_SCHEMA_BYTES: bad });

      expect(error.message).toContain('ADAPTER_TOOL_SIM_MAX_SCHEMA_BYTES');
    }
  });

  it('ADAPTER_TOOL_SIM_NAME_LOG_ALLOWLIST 与 CALLERS 同一口径：trim、丢空项', () => {
    const config = loadConfig({ ...env, ADAPTER_TOOL_SIM_NAME_LOG_ALLOWLIST: ' get_weather , read_file,, ' });

    expect(config.toolSimulation?.nameLogAllowlist).toEqual(['get_weather', 'read_file']);
  });
});

/**
 * GE OAuth 凭据刷新变量（add-ge-credential-refresh tasks 1.3 / design D3）。
 * 口径：缺省值齐备且缺目录不报错（回退静态 provider 由装配层按目录内容选择，
 * config 只登记设置）；非法数值启动失败且报错只点名变量，绝不回显值。
 */
describe('loadConfig GE OAuth 变量（tasks 1.3）', () => {
  const oauthEnv: NodeJS.ProcessEnv = {
    ...baseEnv,
    ADAPTER_DATABASE_URL: 'postgres://db/control-plane',
    ADAPTER_REDIS_URL: 'redis://cache:6379',
  };

  it('全部缺省：目录/token URL/提前量/超时/文件 TTL/退避/慢探测/锁 TTL，回写开关缺省开启', () => {
    const config = loadConfig(oauthEnv);

    expect(config.geOAuth.credentialsDir).toBe('/etc/jupiter/ge-oauth');
    expect(config.geOAuth.tokenUrl).toBe('https://oauth2.googleapis.com/token');
    expect(config.geOAuth.refreshSkewSeconds).toBe(300);
    expect(config.geOAuth.refreshTimeoutMs).toBe(10_000);
    expect(config.geOAuth.fileCacheTtlMs).toBe(30_000);
    expect(config.geOAuth.backoffBaseMs).toBe(1_000);
    expect(config.geOAuth.backoffMaxMs).toBe(300_000);
    expect(config.geOAuth.invalidGrantRetryMs).toBe(600_000);
    expect(config.geOAuth.refreshLockTtlMs).toBe(30_000);
    expect(config.geOAuth.rotationWritebackEnabled).toBe(true);
  });

  it('逐项覆盖生效（数值经 z.coerce 字符串化产出）', () => {
    const config = loadConfig({
      ...oauthEnv,
      GE_OAUTH_CREDENTIALS_DIR: '/tmp/ge-oauth-test',
      GE_OAUTH_TOKEN_URL: 'http://127.0.0.1:9/token',
      GE_OAUTH_REFRESH_SKEW_SECONDS: '30',
      GE_OAUTH_REFRESH_TIMEOUT_MS: '2500',
      GE_OAUTH_FILE_CACHE_TTL_MS: '1000',
      GE_OAUTH_BACKOFF_BASE_MS: '200',
      GE_OAUTH_BACKOFF_MAX_MS: '5000',
      GE_OAUTH_INVALID_GRANT_RETRY_MS: '12345',
      GE_OAUTH_ROTATION_WRITEBACK_ENABLED: 'false',
      GE_OAUTH_REFRESH_LOCK_TTL_MS: '4000',
    });

    expect(config.geOAuth.credentialsDir).toBe('/tmp/ge-oauth-test');
    expect(config.geOAuth.tokenUrl).toBe('http://127.0.0.1:9/token');
    expect(config.geOAuth.refreshSkewSeconds).toBe(30);
    expect(config.geOAuth.refreshTimeoutMs).toBe(2500);
    expect(config.geOAuth.fileCacheTtlMs).toBe(1000);
    expect(config.geOAuth.backoffBaseMs).toBe(200);
    expect(config.geOAuth.backoffMaxMs).toBe(5000);
    expect(config.geOAuth.invalidGrantRetryMs).toBe(12_345);
    expect(config.geOAuth.rotationWritebackEnabled).toBe(false);
    expect(config.geOAuth.refreshLockTtlMs).toBe(4000);
  });

  it('数值取 0、负数、小数或非数字时 ConfigError 只点名该变量', () => {
    for (const name of [
      'GE_OAUTH_REFRESH_SKEW_SECONDS',
      'GE_OAUTH_REFRESH_TIMEOUT_MS',
      'GE_OAUTH_FILE_CACHE_TTL_MS',
      'GE_OAUTH_BACKOFF_BASE_MS',
      'GE_OAUTH_BACKOFF_MAX_MS',
      'GE_OAUTH_INVALID_GRANT_RETRY_MS',
    ] as const) {
      for (const bad of ['0', '-1', '1.5', 'abc']) {
        const error = expectConfigError({ ...oauthEnv, [name]: bad });

        expect(error.message, `${name}=${bad}`).toContain(name);
        expect(error.message, `${name}=${bad}`).not.toMatch(/=/);
      }
    }
    // 锁 TTL 允许 0（=关闭跨副本锁，tasks 2.5），但不允许负数与非数字。
    for (const bad of ['-1', '1.5', 'abc']) {
      const error = expectConfigError({ ...oauthEnv, GE_OAUTH_REFRESH_LOCK_TTL_MS: bad });

      expect(error.message, `LOCK_TTL=${bad}`).toContain('GE_OAUTH_REFRESH_LOCK_TTL_MS');
    }
    expect(loadConfig({ ...oauthEnv, GE_OAUTH_REFRESH_LOCK_TTL_MS: '0' }).geOAuth.refreshLockTtlMs).toBe(0);
  });

  it('GE_OAUTH_ROTATION_WRITEBACK_ENABLED 只认 true/false，其他取值点名报错', () => {
    expect(
      loadConfig({ ...oauthEnv, GE_OAUTH_ROTATION_WRITEBACK_ENABLED: 'true' })
        .geOAuth.rotationWritebackEnabled,
    ).toBe(true);
    const error = expectConfigError({
      ...oauthEnv,
      GE_OAUTH_ROTATION_WRITEBACK_ENABLED: 'yes',
    });

    expect(error.message).toContain('GE_OAUTH_ROTATION_WRITEBACK_ENABLED');
  });

  it('GE_OAUTH_TOKEN_URL 非 URL 形态时点名报错', () => {
    const error = expectConfigError({ ...oauthEnv, GE_OAUTH_TOKEN_URL: 'not-a-url' });

    expect(error.message).toContain('GE_OAUTH_TOKEN_URL');
    expect(error.message).not.toContain('not-a-url');
  });

  it('GE_OAUTH_BACKOFF_MAX_MS 小于 BASE_MS 时点名 MAX 变量（跨字段下限）', () => {
    const error = expectConfigError({
      ...oauthEnv,
      GE_OAUTH_BACKOFF_BASE_MS: '5000',
      GE_OAUTH_BACKOFF_MAX_MS: '1000',
    });

    expect(error.message).toContain('GE_OAUTH_BACKOFF_MAX_MS');
  });

  it('静态 GE_BEARER_TOKEN 与 OAuth 变量并存合法：provider 选择留给装配层', () => {
    const config = loadConfig({
      ...oauthEnv,
      GE_BEARER_TOKEN: 'static-token',
      GE_OAUTH_CREDENTIALS_DIR: '/tmp/ge-oauth-test',
    });

    expect(config.bearerToken).toBe('static-token');
    expect(config.geOAuth.credentialsDir).toBe('/tmp/ge-oauth-test');
  });
});
