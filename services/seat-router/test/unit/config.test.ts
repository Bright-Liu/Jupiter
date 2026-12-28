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

  // ---- harden-dispatch-state-machine D8：调度可靠性配置 ----

  it('applies documented defaults for all scheduling reliability variables', () => {
    const config = loadConfig(VALID_MINIMAL_ENV);

    expect(config.schedulingReconcileEnabled).toBe(true);
    expect(config.schedulingReconcileIntervalMs).toBe(60_000);
    expect(config.schedulingPodHeartbeatEnabled).toBe(true);
    expect(config.schedulingPodHeartbeatIntervalMs).toBe(15_000);
    expect(config.schedulingPodHeartbeatTtlMs).toBe(45_000);
    expect(config.dispatchLeaseTtlMs).toBe(120_000);
    expect(config.dispatchLeaseRenewEnabled).toBe(true);
    expect(config.dispatchLeaseRenewIntervalMs).toBe(40_000);
    expect(config.schedulingStickyRenewEnabled).toBe(true);
    expect(config.schedulingEventRetentionEnabled).toBe(false);
    expect(config.schedulingEventRetentionDays).toBe(90);
    expect(config.schedulingEventPruneIntervalMs).toBe(86_400_000);
    expect(config.schedulingEventPruneBatchSize).toBe(1_000);
  });

  it('derives the renew-interval default from a custom lease TTL', () => {
    const config = loadConfig({ ...VALID_MINIMAL_ENV, DISPATCH_LEASE_TTL_MS: '90000' });
    expect(config.dispatchLeaseTtlMs).toBe(90_000);
    expect(config.dispatchLeaseRenewIntervalMs).toBe(30_000);
  });

  it('accepts explicit boolean overrides in strict true/false form', () => {
    const config = loadConfig({
      ...VALID_MINIMAL_ENV,
      SCHEDULING_RECONCILE_ENABLED: 'false',
      SCHEDULING_POD_HEARTBEAT_ENABLED: 'false',
      SCHEDULING_STICKY_RENEW_ENABLED: 'false',
      SCHEDULING_EVENT_RETENTION_ENABLED: 'true',
    });
    expect(config.schedulingReconcileEnabled).toBe(false);
    expect(config.schedulingPodHeartbeatEnabled).toBe(false);
    expect(config.schedulingStickyRenewEnabled).toBe(false);
    expect(config.schedulingEventRetentionEnabled).toBe(true);
  });

  it('rejects non-literal boolean values by name without echoing them', () => {
    for (const badValue of ['TRUE', '1', 'yes', 'on', '']) {
      const error = expectConfigError({
        ...VALID_MINIMAL_ENV,
        SCHEDULING_RECONCILE_ENABLED: badValue,
      });
      expect(error.message, badValue).toContain('SCHEDULING_RECONCILE_ENABLED');
      expect(error.message, badValue).not.toContain('TRUE');
    }
  });

  it('reports out-of-range reliability values by name without echoing them', () => {
    const badValues: Record<string, string> = {
      SCHEDULING_RECONCILE_INTERVAL_MS: '9999',
      SCHEDULING_POD_HEARTBEAT_INTERVAL_MS: '999',
      SCHEDULING_POD_HEARTBEAT_TTL_MS: '0',
      DISPATCH_LEASE_TTL_MS: '9999',
      DISPATCH_LEASE_RENEW_INTERVAL_MS: '0',
      SCHEDULING_EVENT_RETENTION_DAYS: '0',
      SCHEDULING_EVENT_RETENTION_DAYS_MAX: '3651',
      SCHEDULING_EVENT_PRUNE_INTERVAL_MS: '3599999',
      SCHEDULING_EVENT_PRUNE_BATCH_SIZE: '10001',
    };
    for (const [name, value] of Object.entries(badValues)) {
      const envName = name === 'SCHEDULING_EVENT_RETENTION_DAYS_MAX' ? 'SCHEDULING_EVENT_RETENTION_DAYS' : name;
      const error = expectConfigError({ ...VALID_MINIMAL_ENV, [envName]: value });
      expect(error.message, envName).toContain(envName);
      expect(error.message, envName).not.toContain(value);
    }
  });

  it('rejects heartbeat TTL below interval (cross-field)', () => {
    const error = expectConfigError({
      ...VALID_MINIMAL_ENV,
      SCHEDULING_POD_HEARTBEAT_INTERVAL_MS: '15000',
      SCHEDULING_POD_HEARTBEAT_TTL_MS: '10000',
    });
    expect(error.message).toContain('SCHEDULING_POD_HEARTBEAT_TTL_MS');
    expect(error.message).toContain('SCHEDULING_POD_HEARTBEAT_INTERVAL_MS');
  });

  it('accepts heartbeat TTL equal to interval (boundary)', () => {
    const config = loadConfig({
      ...VALID_MINIMAL_ENV,
      SCHEDULING_POD_HEARTBEAT_INTERVAL_MS: '15000',
      SCHEDULING_POD_HEARTBEAT_TTL_MS: '15000',
    });
    expect(config.schedulingPodHeartbeatTtlMs).toBe(15_000);
  });

  it('rejects renew interval at or above lease TTL (cross-field)', () => {
    const error = expectConfigError({
      ...VALID_MINIMAL_ENV,
      DISPATCH_LEASE_TTL_MS: '120000',
      DISPATCH_LEASE_RENEW_INTERVAL_MS: '120000',
    });
    expect(error.message).toContain('DISPATCH_LEASE_RENEW_INTERVAL_MS');
    expect(error.message).toContain('DISPATCH_LEASE_TTL_MS');
  });

  it('rejects renewal-disabled config whose round timeout is not below lease TTL (startup gate)', () => {
    const error = expectConfigError({
      ...VALID_MINIMAL_ENV,
      DISPATCH_LEASE_RENEW_ENABLED: 'false',
      DISPATCH_ROUND_TIMEOUT_MS: '120000',
      DISPATCH_LEASE_TTL_MS: '120000',
    });
    expect(error.message).toContain('DISPATCH_ROUND_TIMEOUT_MS');
    expect(error.message).toContain('DISPATCH_LEASE_TTL_MS');
    expect(error.message).toContain('DISPATCH_LEASE_RENEW_ENABLED');
  });

  it('rejects renewal-disabled config with default timeout when lease TTL is lowered below it', () => {
    const error = expectConfigError({
      ...VALID_MINIMAL_ENV,
      DISPATCH_LEASE_RENEW_ENABLED: 'false',
      DISPATCH_LEASE_TTL_MS: '60000',
    });
    expect(error.message).toContain('DISPATCH_ROUND_TIMEOUT_MS');
    expect(error.message).toContain('DISPATCH_LEASE_TTL_MS');
  });

  it('allows round timeout equal to lease TTL while renewal is enabled (no gate)', () => {
    const config = loadConfig({
      ...VALID_MINIMAL_ENV,
      DISPATCH_ROUND_TIMEOUT_MS: '120000',
      DISPATCH_LEASE_TTL_MS: '120000',
    });
    expect(config.dispatchRoundTimeoutMs).toBe(120_000);
    expect(config.dispatchLeaseTtlMs).toBe(120_000);
  });

  it('allows round timeout above lease TTL while renewal is enabled (long rounds)', () => {
    const config = loadConfig({
      ...VALID_MINIMAL_ENV,
      DISPATCH_ROUND_TIMEOUT_MS: '300000',
      DISPATCH_LEASE_TTL_MS: '120000',
    });
    expect(config.dispatchRoundTimeoutMs).toBe(300_000);
  });
});


// complete-capacity-runtime tasks 2.8：排空候选过滤开关。
describe('loadConfig: CAPACITY_DRAIN_GATE_ENABLED', () => {
  it('defaults to true (drain gate on)', () => {
    const config = loadConfig(VALID_MINIMAL_ENV);
    expect(config.capacityDrainGateEnabled).toBe(true);
  });

  it("accepts 'false' to disable the gate", () => {
    const config = loadConfig({ ...VALID_MINIMAL_ENV, CAPACITY_DRAIN_GATE_ENABLED: 'false' });
    expect(config.capacityDrainGateEnabled).toBe(false);
  });

  it("accepts explicit 'true'", () => {
    const config = loadConfig({ ...VALID_MINIMAL_ENV, CAPACITY_DRAIN_GATE_ENABLED: 'true' });
    expect(config.capacityDrainGateEnabled).toBe(true);
  });

  it("rejects non-literal values ('1'/'yes'/empty) by name without echoing them", () => {
    for (const badValue of ['1', 'yes', '', 'TRUE']) {
      const error = expectConfigError({ ...VALID_MINIMAL_ENV, CAPACITY_DRAIN_GATE_ENABLED: badValue });
      expect(error.message, badValue).toContain('CAPACITY_DRAIN_GATE_ENABLED');
      if (badValue !== '') {
        expect(error.message, badValue).not.toContain(badValue);
      }
    }
  });
});

// complete-capacity-runtime tasks 3.6：容量指标周期采集间隔（D5，默认 60000）。
describe('loadConfig: CAPACITY_METRICS_INTERVAL_MS', () => {
  it('defaults to 60000 ms when unset', () => {
    const config = loadConfig(VALID_MINIMAL_ENV);
    expect(config.capacityMetricsIntervalMs).toBe(60_000);
  });

  it('accepts an explicit positive integer', () => {
    const config = loadConfig({ ...VALID_MINIMAL_ENV, CAPACITY_METRICS_INTERVAL_MS: '15000' });
    expect(config.capacityMetricsIntervalMs).toBe(15_000);
  });

  it('rejects zero, negatives, non-integers and non-numeric values by name', () => {
    for (const badValue of ['0', '-1000', '1.5', 'abc', '']) {
      const error = expectConfigError({ ...VALID_MINIMAL_ENV, CAPACITY_METRICS_INTERVAL_MS: badValue });
      expect(error.message, badValue).toContain('CAPACITY_METRICS_INTERVAL_MS');
      if (badValue !== '') {
        expect(error.message, badValue).not.toContain(badValue);
      }
    }
  });
});

describe('loadConfig PAYG（add-payg-fallback-guard tasks 1.7）', () => {
  it('defaults PAYG to disabled gemini-dev with documented timeout/cache defaults', () => {
    const config = loadConfig(VALID_MINIMAL_ENV);
    expect(config.paygFallbackEnabled).toBe(false);
    expect(config.paygProvider).toBe('gemini-dev');
    expect(config.geminiApiKey).toBeUndefined();
    expect(config.vertexSaJson).toBeUndefined();
    expect(config.paygUpstreamTimeoutMs).toBe(60_000);
    expect(config.paygConfigCacheTtlMs).toBe(2_000);
  });

  it('accepts explicit PAYG boolean and provider values', () => {
    const config = loadConfig({
      ...VALID_MINIMAL_ENV,
      PAYG_FALLBACK_ENABLED: 'true',
      PAYG_PROVIDER: 'vertex',
      PAYG_UPSTREAM_TIMEOUT_MS: '30000',
    });
    expect(config.paygFallbackEnabled).toBe(true);
    expect(config.paygProvider).toBe('vertex');
    expect(config.paygUpstreamTimeoutMs).toBe(30_000);
  });

  it('rejects an unknown PAYG_PROVIDER by name without echoing the value', () => {
    const error = expectConfigError({ ...VALID_MINIMAL_ENV, PAYG_PROVIDER: 'azure' });
    expect(error.message).toContain('PAYG_PROVIDER');
    expect(error.message).not.toContain('azure');
  });

  it('rejects a non-positive PAYG_UPSTREAM_TIMEOUT_MS by name', () => {
    const error = expectConfigError({ ...VALID_MINIMAL_ENV, PAYG_UPSTREAM_TIMEOUT_MS: '0' });
    expect(error.message).toContain('PAYG_UPSTREAM_TIMEOUT_MS');
  });

  it('secret variables stay optional: startup succeeds without any PAYG credential', () => {
    const config = loadConfig(VALID_MINIMAL_ENV);
    expect(config.geminiApiKey).toBeUndefined();
    expect(config.vertexProject).toBeUndefined();
  });
});

describe('SEAT_AGENT_OWNER_MAP / SEAT_AGENT_POD_URL_TEMPLATE（add-pool-multinode 2.2）', () => {
  const baseEnv = () => ({ ...VALID_MINIMAL_ENV });

  it('合法映射解析为 identityId→podName；空/未配置为空 map（单节点回退）', () => {
    const parsed = loadConfig({
      ...baseEnv(),
      SEAT_AGENT_OWNER_MAP: 'agy-1:seat-agent-0,agy-2:seat-agent-1',
      SEAT_AGENT_POD_URL_TEMPLATE: 'http://{pod}.seat-agent-headless.ns.svc:8790',
    });
    expect(parsed.seatAgentOwnerMap).toEqual({ 'agy-1': 'seat-agent-0', 'agy-2': 'seat-agent-1' });
    const empty = loadConfig(baseEnv());
    expect(empty.seatAgentOwnerMap).toEqual({});
  });

  it.each([
    ['bad-entry-no-colon', '无冒号条目'],
    ['agy-1:BAD_POD', '非法 pod 名'],
    ['AGY-1:seat-agent-0', '大写 identityId'],
    ['agy-1:seat-agent-0,agy-1:seat-agent-1', '重复 identityId'],
  ])('%s 启动失败且报错点名变量不回显值', (raw, desc) => {
    try {
      loadConfig({ ...baseEnv(), SEAT_AGENT_OWNER_MAP: raw });
      expect.unreachable(desc);
    } catch (err) {
      expect((err as Error).message).toContain('SEAT_AGENT_OWNER_MAP');
      expect((err as Error).message).not.toContain(raw);
    }
  });

  it('模板含未知占位符不校验（契约面 fail-closed 由 directory 运行时裁决）', () => {
    const parsed = loadConfig({
      ...baseEnv(),
      SEAT_AGENT_OWNER_MAP: 'agy-1:seat-agent-0',
      SEAT_AGENT_POD_URL_TEMPLATE: 'http://{pod}:{ns}:8790',
    });
    expect(parsed.seatAgentPodUrlTemplate).toBe('http://{pod}:{ns}:8790');
  });
});
