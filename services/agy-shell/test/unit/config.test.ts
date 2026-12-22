// Task 2 Step 1：生产配置解析的失败测试（简报 Step 1 断言 a–e）。
// 纪律：ConfigError.message 只允许出现字段名与缺失事实，任何给定值都不得回显。
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { AVAILABLE_ERROR_CODES } from '@jupiter/contracts';
import { ConfigError, loadProductionConfig, redactEnv } from '../../src/config.ts';
import { loadShellConfig } from '../../src/shell-config.ts';

const ID = 'it-unit-test';
const ROOT = '/tmp/agy-unit-root';

/** 构造一个只含身份成对项的最小合法环境。 */
function baseEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    AGY_SHELL_IDENTITY_ID: ID,
    AGY_SHELL_IDENTITY_ROOT: ROOT,
    ...extra,
  };
}

describe('loadProductionConfig', () => {
  test('a) AGY_SHELL_IDENTITY_ID 与 AGY_SHELL_IDENTITY_ROOT 必须同给，message 不含所给值', () => {
    // 只给 ID
    let thrown: unknown;
    try {
      loadProductionConfig({ AGY_SHELL_IDENTITY_ID: 'secret-identity-value' });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(ConfigError);
    expect((thrown as Error).message).not.toContain('secret-identity-value');

    // 只给 ROOT
    thrown = undefined;
    try {
      loadProductionConfig({ AGY_SHELL_IDENTITY_ROOT: '/tmp/only-root-path' });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(ConfigError);
    expect((thrown as Error).message).not.toContain('/tmp/only-root-path');

    // 两者都不给：身份是必需配置，同样启动失败
    expect(() => loadProductionConfig({})).toThrow(ConfigError);
  });

  test('b) 两者同给 → 解析出 identityId/identityRoot，geminiDir 与 appDataDir 派生自 root', () => {
    const cfg = loadProductionConfig(baseEnv());
    expect(cfg.identityId).toBe(ID);
    expect(cfg.identityRoot).toBe(ROOT);
    expect(cfg.geminiDir).toBe(path.join(ROOT, 'gemini'));
    expect(cfg.appDataDir).toBe(path.join(ROOT, 'app-data'));
  });

  test('c) AGY_SHELL_PORT 非数字 → throw，且 message 不回显原值', () => {
    let thrown: unknown;
    try {
      loadProductionConfig(baseEnv({ AGY_SHELL_PORT: 'not-a-number' }));
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(ConfigError);
    expect((thrown as Error).message).toContain('AGY_SHELL_PORT');
    expect((thrown as Error).message).not.toContain('not-a-number');
  });

  test('d) 缺省值：port 8787、idle 15min、round timeout 300000ms、window 600000、threshold 2、cooldown 600000、startup 30000', () => {
    const cfg = loadProductionConfig(baseEnv());
    expect(cfg.port).toBe(8787);
    expect(cfg.idleMinutes).toBe(15);
    expect(cfg.idleTtlMs).toBe(15 * 60_000);
    expect(cfg.roundTimeoutMs).toBe(300_000);
    expect(cfg.breaker.windowMs).toBe(600_000);
    expect(cfg.breaker.rateLimitThreshold).toBe(2);
    expect(cfg.breaker.cooldownMs).toBe(600_000);
    expect(cfg.startupTimeoutMs).toBe(30_000);
  });

  test('e) AGY_SHELL_TOKEN 存在时解析为 authToken，缺省时为 undefined', () => {
    const withToken = loadProductionConfig(baseEnv({ AGY_SHELL_TOKEN: 'tok-unit-123' }));
    expect(withToken.authToken).toBe('tok-unit-123');
    const withoutToken = loadProductionConfig(baseEnv());
    expect(withoutToken.authToken).toBeUndefined();
  });

  test('补充：数字字符串被采纳（POC 用 AGY_SHELL_PORT=0 取临时端口）', () => {
    const cfg = loadProductionConfig(baseEnv({ AGY_SHELL_PORT: '0' }));
    expect(cfg.port).toBe(0);
  });

  test('补充：AGY_SHELL_QUOTATYPE 缺省 arjuna，显式值被采纳（Task 4 依赖）', () => {
    expect(loadProductionConfig(baseEnv()).quotatype).toBe('arjuna');
    expect(loadProductionConfig(baseEnv({ AGY_SHELL_QUOTATYPE: 'arjuna-x' })).quotatype).toBe('arjuna-x');
  });

  test('补充：AGY_BIN 解析为 agyPath，缺省 undefined', () => {
    expect(loadProductionConfig(baseEnv({ AGY_BIN: '/usr/local/bin/agy' })).agyPath).toBe('/usr/local/bin/agy');
    expect(loadProductionConfig(baseEnv()).agyPath).toBeUndefined();
  });

  test('补充：AGY_SHELL_TOKEN 与配置错误同时存在时，错误信息不泄漏 token 值', () => {
    let thrown: unknown;
    try {
      loadProductionConfig(baseEnv({ AGY_SHELL_TOKEN: 'super-secret-token-value', AGY_SHELL_PORT: 'oops' }));
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(ConfigError);
    expect((thrown as Error).message).not.toContain('super-secret-token-value');
  });

  test('补充：redactEnv 只输出变量名与占位符，不输出任何值', () => {
    const digest = redactEnv(baseEnv({ AGY_SHELL_TOKEN: 'tok-unit-123', AGY_BIN: '/bin/agy' }));
    expect(digest).toContain('AGY_SHELL_IDENTITY_ID');
    expect(digest).toContain('AGY_SHELL_TOKEN');
    expect(digest).not.toContain('tok-unit-123');
    expect(digest).not.toContain('/bin/agy');
    expect(digest).not.toContain(ROOT);
  });

  test('补充：可用错误码契约可导入且非空（errors.ts 的前置依赖）', () => {
    expect(AVAILABLE_ERROR_CODES.length).toBeGreaterThan(0);
    expect(AVAILABLE_ERROR_CODES).toContain('internal_error');
  });
});

describe('loadShellConfig（从 ProductionConfig 派生 POC ShellConfig）', () => {
  test('identityRoot 存在 → agy.extraAgyArgs 注入 --gemini-dir/--app-data-dir，identityId/identityRoot 透传', () => {
    const cfg = loadShellConfig(baseEnv({ AGY_BIN: '/usr/local/bin/agy' }));
    expect(cfg.identityId).toBe(ID);
    expect(cfg.identityRoot).toBe(ROOT);
    expect(cfg.agy.extraAgyArgs).toEqual([
      '--gemini-dir',
      path.join(ROOT, 'gemini'),
      '--app-data-dir',
      path.join(ROOT, 'app-data'),
    ]);
    expect(cfg.agy.agyPath).toBe('/usr/local/bin/agy');
  });

  test('端口、鉴权与熔断参数从 ProductionConfig 流入 ShellConfig', () => {
    const cfg = loadShellConfig(baseEnv({
      AGY_SHELL_PORT: '0',
      AGY_SHELL_TOKEN: 'tok-flow',
      AGY_SHELL_WINDOW_MS: '123000',
      AGY_SHELL_429_THRESHOLD: '3',
      AGY_SHELL_COOLDOWN_MS: '456000',
      AGY_SHELL_IDLE_MINUTES: '20',
      AGY_SHELL_STARTUP_TIMEOUT_MS: '45000',
    }));
    expect(cfg.port).toBe(0);
    expect(cfg.authToken).toBe('tok-flow');
    expect(cfg.breaker).toEqual({ windowMs: 123_000, rateLimitThreshold: 3, cooldownMs: 456_000 });
    expect(cfg.agy.idleTtlMs).toBe(20 * 60_000);
    expect(cfg.agy.startupTimeoutMs).toBe(45_000);
  });

  test('身份只给其一时 loadShellConfig 同样 fail-fast（经 ProductionConfig 校验）', () => {
    expect(() => loadShellConfig({ AGY_SHELL_IDENTITY_ID: 'only-id' })).toThrow(ConfigError);
  });
});
