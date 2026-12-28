// harden-agy-runtime tasks 2.3/2.5 配置面单测（loadConfig）：
// - AGENT_MAX_INSTANCES：正整数、缺省 4、非法值（0/-1/'abc'/小数）抛 ConfigError；
// - AGENT_HEALTH_GATE_ENABLED：'0'/'false' → false，其余（含未设置）→ true；
// - AGENT_SHUTDOWN_DRAIN_TIMEOUT_MS / AGENT_SHUTDOWN_DRAIN_ENABLED（2.7 配置）；
// - AGY_AGENT_AGY_BIN 显式路径校验（#28）：tmp 三态——可执行文件通过、不可执行（0o644）
//   抛 ConfigError、缺失路径抛 ConfigError；裸名 'agy' 通过；错误 message 只含键名
//   AGY_AGENT_AGY_BIN 与原因，不含路径值。
// 既有收据校验语义不回归：version-pin.test.ts / spawn-guard.test.ts 不经 loadConfig
// 传显式路径，见 instance.test.ts 的 helper 注释（agyBin 改裸名的说明）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, test } from 'vitest';
import { ConfigError, loadConfig, type SeatAgentConfig } from '../../src/config.ts';

const tmpRoots: string[] = [];

afterAll(() => {
  for (const root of tmpRoots) fs.rmSync(root, { recursive: true, force: true });
});

/** 建一次性临时目录（测试后统一清理）。 */
function makeTempRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'seat-agent-config-unit-'));
  tmpRoots.push(root);
  return root;
}

/** 最小合法 env（其余键按用例覆写）。 */
function baseEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return { AGENT_IDENTITY_ROOT: makeTempRoot(), ...overrides };
}

/** 在 tmp 下创建指定权限位的文件，返回绝对路径。 */
function makeFile(name: string, mode: number): string {
  const file = path.join(makeTempRoot(), name);
  fs.writeFileSync(file, '#!/bin/sh\nexit 0\n');
  fs.chmodSync(file, mode);
  return file;
}

describe('AGENT_MAX_INSTANCES（#26，design D2）', () => {
  test('缺省 4；正整数通过', () => {
    expect(loadConfig(baseEnv()).maxInstances).toBe(4);
    expect(loadConfig(baseEnv({ AGENT_MAX_INSTANCES: '7' })).maxInstances).toBe(7);
  });

  test('非法值（0 / -1 / abc / 2.5）抛 ConfigError，message 含键名', () => {
    for (const raw of ['0', '-1', 'abc', '2.5']) {
      expect(() => loadConfig(baseEnv({ AGENT_MAX_INSTANCES: raw })), `AGENT_MAX_INSTANCES=${raw}`).toThrow(ConfigError);
      expect(() => loadConfig(baseEnv({ AGENT_MAX_INSTANCES: raw }))).toThrow(/AGENT_MAX_INSTANCES/);
    }
  });
});

describe('AGENT_HEALTH_GATE_ENABLED（#18）', () => {
  test("未设置/其余值 → true；'0'/'false' → false（大小写不敏感）", () => {
    expect(loadConfig(baseEnv()).healthGateEnabled).toBe(true);
    expect(loadConfig(baseEnv({ AGENT_HEALTH_GATE_ENABLED: '1' })).healthGateEnabled).toBe(true);
    expect(loadConfig(baseEnv({ AGENT_HEALTH_GATE_ENABLED: 'true' })).healthGateEnabled).toBe(true);
    expect(loadConfig(baseEnv({ AGENT_HEALTH_GATE_ENABLED: '0' })).healthGateEnabled).toBe(false);
    expect(loadConfig(baseEnv({ AGENT_HEALTH_GATE_ENABLED: 'false' })).healthGateEnabled).toBe(false);
    expect(loadConfig(baseEnv({ AGENT_HEALTH_GATE_ENABLED: 'FALSE' })).healthGateEnabled).toBe(false);
  });
});

describe('AGENT_SHUTDOWN_DRAIN_TIMEOUT_MS / AGENT_SHUTDOWN_DRAIN_ENABLED（#29）', () => {
  test('缺省 300000 与 true；非法时限抛 ConfigError', () => {
    expect(loadConfig(baseEnv()).shutdownDrainTimeoutMs).toBe(300_000);
    expect(loadConfig(baseEnv()).shutdownDrainEnabled).toBe(true);
    expect(loadConfig(baseEnv({ AGENT_SHUTDOWN_DRAIN_TIMEOUT_MS: '1000' })).shutdownDrainTimeoutMs).toBe(1000);
    expect(loadConfig(baseEnv({ AGENT_SHUTDOWN_DRAIN_ENABLED: 'false' })).shutdownDrainEnabled).toBe(false);
    expect(loadConfig(baseEnv({ AGENT_SHUTDOWN_DRAIN_ENABLED: '0' })).shutdownDrainEnabled).toBe(false);
    expect(() => loadConfig(baseEnv({ AGENT_SHUTDOWN_DRAIN_TIMEOUT_MS: '0' }))).toThrow(ConfigError);
    expect(() => loadConfig(baseEnv({ AGENT_SHUTDOWN_DRAIN_TIMEOUT_MS: '-5' }))).toThrow(/AGENT_SHUTDOWN_DRAIN_TIMEOUT_MS/);
  });
});

describe('AGY_AGENT_AGY_BIN 显式路径校验（#28）', () => {
  test('可执行文件（0o755）通过；不可执行（0o644）抛 ConfigError；缺失路径抛 ConfigError', () => {
    const executable = makeFile('agy-executable', 0o755);
    expect(loadConfig(baseEnv({ AGY_AGENT_AGY_BIN: executable })).agyBin).toBe(executable);

    const readonly = makeFile('agy-readonly', 0o644);
    expect(() => loadConfig(baseEnv({ AGY_AGENT_AGY_BIN: readonly }))).toThrow(ConfigError);
    expect(() => loadConfig(baseEnv({ AGY_AGENT_AGY_BIN: readonly }))).toThrow(/AGY_AGENT_AGY_BIN/);
    expect(() => loadConfig(baseEnv({ AGY_AGENT_AGY_BIN: readonly }))).toThrow(/不可执行/);

    const missing = path.join(makeTempRoot(), 'agy-missing');
    expect(() => loadConfig(baseEnv({ AGY_AGENT_AGY_BIN: missing }))).toThrow(ConfigError);
    expect(() => loadConfig(baseEnv({ AGY_AGENT_AGY_BIN: missing }))).toThrow(/不存在或不是常规文件/);

    // 目录形态的显式路径也不是常规文件。
    expect(() => loadConfig(baseEnv({ AGY_AGENT_AGY_BIN: makeTempRoot() }))).toThrow(/不存在或不是常规文件/);
  });

  test("裸名 'agy' 不做文件校验（走 PATH）", () => {
    const cfg: SeatAgentConfig = loadConfig(baseEnv({ AGY_AGENT_AGY_BIN: 'agy' }));
    expect(cfg.agyBin).toBe('agy');
  });

  test('错误 message 只含键名与原因，不含路径值', () => {
    const readonly = makeFile('agy-readonly-msg', 0o644);
    try {
      loadConfig(baseEnv({ AGY_AGENT_AGY_BIN: readonly }));
      expect.unreachable('应抛 ConfigError');
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      const message = err instanceof Error ? err.message : String(err);
      expect(message).toContain('AGY_AGENT_AGY_BIN');
      expect(message).not.toContain(readonly);
    }
  });
});
