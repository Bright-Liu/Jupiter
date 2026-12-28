/**
 * add-pool-multinode tasks 2.1/2.2：执行属主语义单元——多节点下 busy 状态条目的 pod
 * 字段写属主 Pod（scope=pod 排空与亲和路由可命中），单节点回退保持 router podId；
 * SeatAgentDirectory 三态解析（单节点回退/属主命中/fail-closed）。
 * 端到端 inject 场景（定向基址/cancel 同目标/两态回退/粘滞保留）见 owner-directed-dispatch.test.ts。
 */
import { describe, expect, it } from 'vitest';

import { DispatchService } from '../../src/scheduling/dispatch-service.js';
import {
  createSeatAgentDirectory,
  type OwnerResolution,
} from '../../src/scheduling/seat-agent-directory.js';

describe('busy 状态条目 pod 语义（tasks 2.1/design D4）', () => {
  function makeService(resolveOwner?: (identityId: string) => { podName: string; baseUrl: string } | null) {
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
      resolveOwner,
    } as never) as unknown as {
      busyEntry(ownerPod: string | null): { state: string; pod: string };
    };
  }

  it('多节点：ownerPod 命中 → busy 写属主 Pod 名（非 router podId）', () => {
    expect(makeService(() => ({ podName: 'seat-agent-1', baseUrl: 'http://seat-agent-1:8790' })).busyEntry('seat-agent-1')).toEqual({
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
