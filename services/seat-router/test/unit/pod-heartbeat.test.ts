import { afterEach, describe, expect, it, vi } from 'vitest';

import { PodHeartbeatProbe, PodHeartbeatWriter } from '../../src/scheduling/pod-heartbeat.js';

/**
 * 副本心跳与健康探针单测（harden-dispatch-state-machine tasks.md 4.1-4.3）：
 * 假 Redis 记录写命令参数，vitest 假定时器推进心跳节拍；探针用 SCAN 桩验证
 * 归因、失败返回 null 与空集合语义。
 */

const PREFIX = 'seat:sched:';

describe('PodHeartbeatWriter（tasks.md 4.1）', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function makeRedis() {
    const sets: Array<{ key: string; value: string; px: string }> = [];
    return {
      sets,
      redis: {
        set: async (key: string, value: string, mode: string, px: number) => {
          sets.push({ key, value, px: String(px) });
          return 'OK';
        },
      },
    };
  }

  it('立即与周期性写 SET key podId PX ttl，键经契约正本外拼前缀', async () => {
    vi.useFakeTimers();
    const { redis, sets } = makeRedis();
    const writer = new PodHeartbeatWriter({
      redis,
      podId: 'seat-router-7f3c',
      intervalMs: 15_000,
      ttlMs: 45_000,
    });

    writer.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(sets).toHaveLength(1);
    expect(sets[0]).toEqual({ key: `${PREFIX}pod:seat-router-7f3c:heartbeat`, value: 'seat-router-7f3c', px: '45000' });

    await vi.advanceTimersByTimeAsync(15_000);
    expect(sets).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(sets).toHaveLength(3);
    writer.stop();
  });

  it('stop 后推进时钟不再写入', async () => {
    vi.useFakeTimers();
    const { redis, sets } = makeRedis();
    const writer = new PodHeartbeatWriter({ redis, podId: 'p1', intervalMs: 1_000, ttlMs: 3_000 });

    writer.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(sets.length).toBeGreaterThan(0);
    writer.stop();
    const countAtStop = sets.length;

    await vi.advanceTimersByTimeAsync(10_000);
    expect(sets).toHaveLength(countAtStop);
  });

  it('写入失败 catch 记 warn，不向进程抛未处理拒绝', async () => {
    vi.useFakeTimers();
    const warn = vi.fn();
    const writer = new PodHeartbeatWriter({
      redis: { set: async () => { throw new Error('redis down'); } },
      podId: 'p1',
      intervalMs: 1_000,
      ttlMs: 3_000,
      logger: { warn },
    });

    writer.start();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(warn.mock.calls.length).toBeGreaterThanOrEqual(1);
    expect(warn.mock.calls[0]?.[0]).toMatchObject({ err: expect.any(Error) });
    expect(String(warn.mock.calls[0]?.[1])).toContain('heartbeat');
    writer.stop();
  });
});

describe('PodHeartbeatProbe（tasks.md 4.2/4.3）', () => {
  function makeScanRedis(keys: string[] | Error) {
    const scan = vi.fn(async (): Promise<[string, string[]]> => {
      if (keys instanceof Error) throw keys;
      return ['0', keys];
    });
    return { scan };
  }

  it('SCAN 归因心跳键得到存活 Pod 集合；非心跳键与解析不出的键跳过', async () => {
    const { scan } = makeScanRedis([
      `${PREFIX}pod:pod-a:heartbeat`,
      `${PREFIX}pod:pod-b:heartbeat`,
      `${PREFIX}identity:agy-1:state`, // 非 pod 键跳过
      `${PREFIX}pod:pod-c:other`, // 第三段非 heartbeat 跳过
      `${PREFIX}sticky:caller:digest`, // 其他前缀键跳过
    ]);
    const probe = new PodHeartbeatProbe({ redis: { scan } });

    const pods = await probe.listAlivePods();

    expect(scan).toHaveBeenCalledWith('0', 'MATCH', `${PREFIX}pod:*:heartbeat`, 'COUNT', 100);
    expect(pods).toEqual(new Set(['pod-a', 'pod-b']));
  });

  it('SCAN 异常返回 null（不可判定），消费方 fail-open', async () => {
    const warn = vi.fn();
    const { scan } = makeScanRedis(new Error('connection lost'));
    const probe = new PodHeartbeatProbe({ redis: { scan }, logger: { warn } });

    const pods = await probe.listAlivePods();

    expect(pods).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toMatchObject({ err: expect.any(Error) });
    // warn 不含连接串/令牌形态的敏感值。
    expect(JSON.stringify(warn.mock.calls[0])).not.toContain('redis://');
  });

  it('空集合原样返回（心跳未建立），由消费方按 fail-open 处理', async () => {
    const { scan } = makeScanRedis([]);
    const probe = new PodHeartbeatProbe({ redis: { scan } });

    const pods = await probe.listAlivePods();

    expect(pods).toBeInstanceOf(Set);
    expect(pods?.size).toBe(0);
  });
});
