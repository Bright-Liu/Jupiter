/**
 * add-pool-multinode tasks 2.1/2.4：执行属主语义——多节点下 busy 状态条目的 pod
 * 字段写属主 Pod（scope=pod 排空与亲和路由可命中），单节点回退保持 router podId；
 * SeatAgentDirectory 三态解析（单节点回退/属主命中/fail-closed）。
 */
import { describe, expect, it } from 'vitest';

import type { IdentityStateEntry, Rate429Snapshot } from '../../src/scheduling/identity-state-store.js';
import { DispatchService } from '../../src/scheduling/dispatch-service.js';
import { CandidateSelector } from '../../src/scheduling/candidate-selector.js';
import {
  createSeatAgentDirectory,
  type OwnerResolution,
} from '../../src/scheduling/seat-agent-directory.js';
import { registerInferenceRoutes } from '../../src/app.js';
import { createChatCompletionsHandler } from '../../src/routes/chat-dispatch.js';
import Fastify from 'fastify';
import { buildApp } from '../../src/app.js';

const T0 = 1_700_000_000_000;
const MODEL = 'ge-streamassist';

function identityRecord() {
  return {
    identityId: 'agy-1',
    channel: 'channel2',
    projectRef: 'sample-ge-project',
    credentialRef: 'k8s:secret/jupiter/ge-credentials/agy-1',
    allowedModels: [MODEL],
    maxConcurrency: 2,
    enabled: true,
    tosFrozen: false,
    quotaExhausted: false,
    cooldownUntil: null,
  };
}

/** 捕获 CAS 写入的状态源：记录每次 compareAndSetState 的 entry（含 busy 的 pod 字段）。 */
function createCapturingStateSource(casLog: Array<IdentityStateEntry>) {
  let generation = 0;
  return {
    async getState(_identityId: string): Promise<IdentityStateEntry | null> {
      return generation === 0
        ? null
        : ({ state: 'busy', pod: 'seat-agent-0', generation, updatedAtMs: T0 } as IdentityStateEntry);
    },
    async countInflight(): Promise<number> {
      return 0;
    },
    async getRate429(_identityId: string, nowMs: number): Promise<Rate429Snapshot> {
      return { count: 0, windowStartMs: nowMs, cooldownUntilMs: null };
    },
    async compareAndSetState(
      _identityId: string,
      expected: number,
      entry: IdentityStateEntry,
    ): Promise<boolean> {
      if (expected !== generation) return false;
      generation += 1;
      casLog.push(entry);
      return true;
    },
  };
}

function leaseStore() {
  let count = 0;
  return {
    async acquireInflightSlot(
      _identityId: string,
      maxConcurrency: number,
    ): Promise<{ ok: true; leaseId: string } | { ok: false }> {
      if (count >= maxConcurrency) return { ok: false };
      count += 1;
      return { ok: true, leaseId: `lease-${count}` };
    },
    async releaseInflightLease(): Promise<boolean> {
      return true;
    },
    async renewInflightLease(): Promise<{ renewed: true }> {
      return { renewed: true as const };
    },
    async countInflight(): Promise<number> {
      return count;
    },
    async getRate429(_identityId: string, nowMs: number): Promise<Rate429Snapshot> {
      return { count: 0, windowStartMs: nowMs, cooldownUntilMs: null };
    },
  };
}

function buildHarness(options: {
  casLog: Array<IdentityStateEntry>;
  resolveOwnerPod?: (identityId: string) => string | null;
}) {
  // 与 dispatch-reliability-round 同款：buildApp 注册共享 errorHandler/解析链。
  const app = buildApp();
  const stateSource = createCapturingStateSource(options.casLog);
  const leases = leaseStore();
  const selector = new CandidateSelector({
    identities: { list: async () => [identityRecord()] } as never,
    store: stateSource as never,
    breakers: { isBreaked: async () => false },
    modelBlocks: { hasActiveBlock: async () => false },
    healthyPods: async () => new Set<string>(),
  });
  const dispatchService = new DispatchService({
    sticky: {
      async resolveBinding(): Promise<null> {
        return null;
      },
      async touch(): Promise<void> {},
      async bind(): Promise<{ identityId: string; upstreamSessionId: null; generation: number; boundAtMs: number }> {
        return { identityId: 'agy-1', upstreamSessionId: null, generation: 1, boundAtMs: T0 };
      },
      async clear(): Promise<void> {},
    } as never,
    selector: selector as never,
    store: { ...leases, ...stateSource } as never,
    identities: { findById: async () => null } as never,
    events: { append: async (_event: unknown) => undefined } as never,
    agent: {
      async dispatch(): Promise<{ ok: true; attemptRef: string; upstreamSessionId: string }> {
        return { ok: true, attemptRef: 'a1', upstreamSessionId: 's1' };
      },
      async cancel(): Promise<boolean> {
        return true;
      },
    } as never,
    podId: 'router-pod-a',
    leaseTtlMs: 5_000,
    leaseRenewEnabled: false,
    stickyRenewEnabled: false,
    resolveOwnerPod: options.resolveOwnerPod,
  } as never);
  registerInferenceRoutes(app, {
    admission: async (request) => {
      (request as unknown as { caller?: unknown }).caller = { callerId: 'caller-1' };
    },
    dispatch: createChatCompletionsHandler({
      dispatch: dispatchService as never,
      roundTimeoutMs: 5_000,
    }),
  } as never);
  return app;
}

describe('busy 状态条目 pod 语义（tasks 2.1/design D4）', () => {
  function makeService(resolveOwnerPod?: (identityId: string) => string | null) {
    return new DispatchService({
      sticky: {},
      selector: {},
      store: {},
      identities: { findById: async () => null },
      events: { append: async () => undefined },
      agent: {},
      podId: 'router-pod-a',
      leaseRenewEnabled: false,
      stickyRenewEnabled: false,
      resolveOwnerPod,
    } as never) as unknown as {
      busyEntry(ownerPod: string | null): { state: string; pod: string };
    };
  }

  it('多节点：ownerPod 命中 → busy 写属主 Pod 名（非 router podId）', () => {
    expect(makeService(() => 'seat-agent-1').busyEntry('seat-agent-1')).toEqual({
      state: 'busy',
      pod: 'seat-agent-1',
    });
  });

  it('单节点回退：未注入 resolver → busy 保持 router podId 既有语义', () => {
    expect(makeService().busyEntry(null)).toEqual({ state: 'busy', pod: 'router-pod-a' });
  });

  it('防御路径：resolver 返回 null → 保持 router podId（fail-closed 在装配层前置）', () => {
    expect(makeService(() => null).busyEntry(null)).toEqual({ state: 'busy', pod: 'router-pod-a' });
  });
});

describe('SeatAgentDirectory 三态（tasks 2.2）', () => {
  it('空 map → single-node-fallback', () => {
    const dir = createSeatAgentDirectory({ ownerMap: {} });
    expect(dir.resolve('agy-1')).toEqual({ mode: 'single-node-fallback' });
  });

  it('映射命中 → owner + 模板拼 baseUrl', () => {
    const dir = createSeatAgentDirectory({
      ownerMap: { 'agy-1': 'seat-agent-0', 'agy-2': 'seat-agent-1' },
      podUrlTemplate: 'http://{pod}.seat-agent-headless.ns.svc.cluster.local:8790',
    });
    const result: OwnerResolution = dir.resolve('agy-2');
    expect(result).toEqual({
      mode: 'owner',
      podName: 'seat-agent-1',
      baseUrl: 'http://seat-agent-1.seat-agent-headless.ns.svc.cluster.local:8790',
    });
  });

  it('缺条目 → fail-closed owner_unresolved（不随机选 Pod）', () => {
    const dir = createSeatAgentDirectory({
      ownerMap: { 'agy-1': 'seat-agent-0' },
      podUrlTemplate: 'http://{pod}:8790',
    });
    expect(dir.resolve('agy-unknown')).toEqual({ mode: 'fail-closed', reason: 'owner_unresolved' });
  });

  it('映射非空但模板缺失/含未知占位符 → 全体 fail closed', () => {
    const missing = createSeatAgentDirectory({ ownerMap: { 'agy-1': 'seat-agent-0' } });
    expect(missing.resolve('agy-1')).toEqual({ mode: 'fail-closed', reason: 'pod_url_template_missing' });
    const bad = createSeatAgentDirectory({
      ownerMap: { 'agy-1': 'seat-agent-0' },
      podUrlTemplate: 'http://{pod}:{namespace}:8790',
    });
    expect(bad.resolve('agy-1')).toEqual({ mode: 'fail-closed', reason: 'pod_url_template_invalid' });
  });
});
