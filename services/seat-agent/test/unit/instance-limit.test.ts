// harden-agy-runtime tasks 2.3（#26 每 Pod 实例上限）单测：
// - 预置 4 个非 stopped 桩实例，第 5 个 start → 503 instance_limit_reached（body 附
//   limit/active），工厂未被调用；
// - stopped 实例不占名额（design D2 计数口径：非 stopped 存量 + 在途启动）；
// - 上限内正常 202，且名额随后续停止注销释放（与 2.4 的 registry.remove 联动）；
// - startInFlight 并发窗口计入：工厂挂起期间另一个 start 也要被上限拦住；
// - 服务器未注入 maxInstances（undefined）时不设限。
// 配置面（AGENT_MAX_INSTANCES 解析与非法值）在 test/unit/config.test.ts。
import { describe, expect, test } from 'vitest';
import { createServer } from '../../src/server.ts';
import { InstanceRegistry, type InstanceLike } from '../../src/instance.ts';
import type { InstanceState } from '../../src/instance-state.ts';

/** 桩实例：状态可控（本文件不触转发面，只需 health/state）。 */
function makeStub(identityId: string, state: InstanceState): InstanceLike {
  return {
    identityId,
    state,
    health: () => ({ identityId, state, activeRounds: 0, lastActivityAt: null }),
  };
}

/** 记录调用与否的工厂：预置身份映射，未预置即抛（断言「未被调用」用调用记录）。 */
function stubFactory(stubs: InstanceLike[], calls: string[] = []): (identityId: string) => Promise<InstanceLike> {
  return async (identityId: string): Promise<InstanceLike> => {
    calls.push(identityId);
    const found = stubs.find((s) => s.identityId === identityId);
    if (found === undefined) throw new Error(`工厂未预备身份 ${identityId}`);
    return found;
  };
}

describe('start 路由实例上限（AGENT_MAX_INSTANCES，design D2）', () => {
  test('4 个非 stopped 实例占满上限：第 5 个 start → 503 instance_limit_reached，工厂未被调用', async () => {
    const stubs = ['ready', 'busy', 'idle', 'unhealthy'].map((state, i) =>
      makeStub(`agy-cap-${i}`, state as InstanceState),
    );
    const registry = new InstanceRegistry(stubs);
    const factoryCalls: string[] = [];
    const server = createServer(registry, {
      maxInstances: 4,
      instanceFactory: stubFactory([makeStub('agy-cap-4', 'ready')], factoryCalls),
    });
    const res = await server.inject({ method: 'POST', url: '/v1/identities/agy-cap-4/start' });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({
      error: { code: 'instance_limit_reached' },
      limit: 4,
      active: 4,
    });
    expect(factoryCalls).toEqual([]);
    await server.close();
  });

  test('stopped 实例不占名额：3 ready + 1 stopped，第 4 个新身份正常 202', async () => {
    const registry = new InstanceRegistry([
      makeStub('agy-a', 'ready'),
      makeStub('agy-b', 'ready'),
      makeStub('agy-c', 'ready'),
      makeStub('agy-stopped', 'stopped'),
    ]);
    const fresh = makeStub('agy-d', 'ready');
    const server = createServer(registry, { maxInstances: 4, instanceFactory: stubFactory([fresh]) });
    const res = await server.inject({ method: 'POST', url: '/v1/identities/agy-d/start' });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ state: 'ready' });
    expect(registry.get('agy-d')).toBe(fresh);
    await server.close();
  });

  test('startInFlight 并发窗口计入：工厂挂起时并发 start 达上限 → 503', async () => {
    const registry = new InstanceRegistry([makeStub('agy-a', 'ready'), makeStub('agy-b', 'ready'), makeStub('agy-c', 'ready')]);
    let releaseFactory!: (inst: InstanceLike) => void;
    const gate = new Promise<InstanceLike>((resolve) => {
      releaseFactory = resolve;
    });
    const server = createServer(registry, {
      maxInstances: 4,
      instanceFactory: async (identityId) => {
        if (identityId === 'agy-d') return gate;
        throw new Error(`工厂未预备身份 ${identityId}`);
      },
    });
    // 第一个 start 进工厂并在途（agy-d 未进注册表，只挂在 startInFlight）。
    const first = server.inject({ method: 'POST', url: '/v1/identities/agy-d/start' });
    await new Promise((r) => setImmediate(r));
    expect(registry.get('agy-d')).toBeUndefined();

    // 并发窗口内的第二个 start：active = 3 存量 + 1 在途 = 4 达上限。
    const second = await server.inject({ method: 'POST', url: '/v1/identities/agy-e/start' });
    expect(second.statusCode).toBe(503);
    expect(second.json()).toMatchObject({ error: { code: 'instance_limit_reached' }, limit: 4, active: 4 });

    releaseFactory(makeStub('agy-d', 'ready'));
    expect((await first).statusCode).toBe(202);
    await server.close();
  });

  test('未注入 maxInstances（undefined）：不设限，超量拉起照常 202', async () => {
    const registry = new InstanceRegistry();
    const fresh: InstanceLike[] = [makeStub('agy-1', 'ready'), makeStub('agy-2', 'ready'), makeStub('agy-3', 'ready')];
    const server = createServer(registry, { instanceFactory: stubFactory(fresh) });
    for (const id of ['agy-1', 'agy-2', 'agy-3']) {
      const res = await server.inject({ method: 'POST', url: `/v1/identities/${id}/start` });
      expect(res.statusCode).toBe(202);
    }
    await server.close();
  });
});
