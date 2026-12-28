// harden-agy-runtime tasks 2.1（#25 /metrics 端点）单测：
// - 本地 http 桩充当 agy-shell /internal/metrics（JSON 快照数组：histogram + counter），
//   桩实例 shell:{port} 指向桩；inject GET /metrics → 200、content-type 含 text/plain、
//   body 含 histogram 的 summary TYPE 行与 _count 样本（带 identity_id 标签）、自身指标样本；
// - 自身样本先经模块级 metrics.gauge 写一条 jupiter_agy_process_rss_bytes；
// - 第二个实例指向不可达端口（127.0.0.1:1）→ 仍 200 且其余样本在（降级跳过）；
// - 无令牌泄露：body 不含 authToken 值与 'Bearer'；
// - 去重口径：两个实例报同名同标签 counter → 聚合后各带自己的 identity_id（两条序列都在）。
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, describe, expect, test } from 'vitest';
import { createServer } from '../../src/server.ts';
import { InstanceRegistry, type InstanceLike } from '../../src/instance.ts';
import { metrics } from '../../src/metrics.ts';
import { renderPrometheusText } from '../../src/metrics-render.ts';

const createdServers: http.Server[] = [];

afterAll(async () => {
  for (const srv of createdServers) await new Promise<void>((resolve) => srv.close(() => resolve()));
});

/** 无生命周期行为的只读桩实例（/metrics 只读 shell.port）。 */
function makeStub(identityId: string, port?: number): InstanceLike {
  return {
    identityId,
    state: 'ready',
    health: () => ({ identityId, state: 'ready', activeRounds: 0, lastActivityAt: null }),
    ...(port !== undefined ? { shell: { port } } : {}),
  };
}

/** agy-shell /internal/metrics 的 JSON 快照形态（histogram 带 count/sum/min/max）。 */
function agyShellSnapshot(identityLabel: string): unknown[] {
  return [
    {
      name: 'jupiter_request_duration_ms',
      type: 'histogram',
      labels: { caller_id: 'seat-agent', channel: 'channel2' },
      count: 2,
      sum: 123,
      min: 10,
      max: 113,
    },
    { name: 'jupiter_agy_usage_missing_total', type: 'counter', labels: {}, value: 3 },
    { name: 'jupiter_note_label_escape', type: 'gauge', labels: { note: identityLabel }, value: 1 },
  ];
}

/** 起一个回环 http 桩，GET /internal/metrics 回指定快照；返回端口。 */
async function startMetricsStub(payload: unknown): Promise<number> {
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload));
  });
  createdServers.push(srv);
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  return (srv.address() as AddressInfo).port;
}

describe('GET /metrics（Prometheus 文本聚合）', () => {
  test('200 + text/plain；自身样本与实例快照都在；histogram 渲染为 summary count/sum；实例源不可达降级仍 200', async () => {
    const stubPort = await startMetricsStub(agyShellSnapshot('plain'));
    // 自身指标：先写一条 gauge，断言它出现在输出里。
    metrics.gauge('jupiter_agy_process_rss_bytes', { identity_id: 'agy-m' }, 1234);

    const registry = new InstanceRegistry([
      makeStub('agy-m', stubPort),
      makeStub('agy-dead', 1), // 127.0.0.1:1 不可达（降级路径）
    ]);
    const server = createServer(registry, { authToken: 'svc-secret-do-not-leak' });
    const res = await server.inject({ method: 'GET', url: '/metrics' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/plain');
    const body = res.body;

    // HELP/TYPE 头：contracts 已登记的 histogram 用其 description，TYPE 声明为 summary。
    expect(body).toContain('# HELP jupiter_request_duration_ms 请求端到端延迟');
    expect(body).toContain('# TYPE jupiter_request_duration_ms summary');
    expect(body).toContain('jupiter_request_duration_ms_count{caller_id="seat-agent",channel="channel2",identity_id="agy-m"} 2');
    expect(body).toContain('jupiter_request_duration_ms_sum{caller_id="seat-agent",channel="channel2",identity_id="agy-m"} 123');
    // min/max 不输出（无分桶快照，见 metrics-render.ts 头注释决策）。
    expect(body).not.toContain('jupiter_request_duration_ms_min');
    // counter/gauge 快照：无标签省略 {}。
    expect(body).toContain('jupiter_agy_usage_missing_total{identity_id="agy-m"} 3');
    // 自身样本（模块级 metrics registry）。
    expect(body).toContain('# TYPE jupiter_agy_process_rss_bytes gauge');
    expect(body).toContain('jupiter_agy_process_rss_bytes{identity_id="agy-m"} 1234');
    // 不可达实例不产生 identity_id="agy-dead" 的同名序列（该实例无样本来源）。
    expect(body).not.toContain('identity_id="agy-dead"');

    // 无令牌泄露：authToken 值与 Bearer 形态都不出现在观测面。
    expect(body).not.toContain('svc-secret-do-not-leak');
    expect(body).not.toContain('Bearer');
    await server.close();
  });

  test('同名 counter 两实例各带 identity_id：聚合层保证序列唯一（两条序列都在，不互相覆盖）', async () => {
    // 两实例报同名同标签 counter（labels 为空）：聚合后各自追加 identity_id。
    const snapshot = [{ name: 'jupiter_agy_round_cancels_total', type: 'counter', labels: {}, value: 5 }];
    const portA = await startMetricsStub(snapshot);
    const portB = await startMetricsStub(snapshot);
    const registry = new InstanceRegistry([makeStub('agy-x', portA), makeStub('agy-y', portB)]);
    const server = createServer(registry, {});
    const res = await server.inject({ method: 'GET', url: '/metrics' });
    expect(res.body).toContain('jupiter_agy_round_cancels_total{identity_id="agy-x"} 5');
    expect(res.body).toContain('jupiter_agy_round_cancels_total{identity_id="agy-y"} 5');
    await server.close();
  });

  test('renderPrometheusText：完全相同的 name+labels 序列取第一条（渲染器去重口径）', () => {
    const body = renderPrometheusText([
      { name: 'jupiter_dup_gauge', type: 'gauge', labels: { k: 'v' }, value: 1 },
      { name: 'jupiter_dup_gauge', type: 'gauge', labels: { k: 'v' }, value: 9 }, // 同序列重复：取第一条
    ]);
    expect(body.match(/jupiter_dup_gauge\{k="v"\}/g)).toHaveLength(1);
    expect(body).toContain(' 1\n');
  });

  test('label 值转义：反斜杠/双引号/换行按 Prometheus 文本格式转义', () => {
    const body = renderPrometheusText([
      { name: 'jupiter_esc_gauge', type: 'gauge', labels: { note: 'a\\b"c\nd' }, value: 1 },
    ]);
    expect(body).toContain('jupiter_esc_gauge{note="a\\\\b\\"c\\nd"} 1');
  });
});
