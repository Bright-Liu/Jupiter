import { credentialLifecycleEventSchema } from '@jupiter/contracts';
import type { CredentialLifecycleEvent, GeCredentialState } from '@jupiter/contracts';
import { describe, expect, it } from 'vitest';

import { CredentialFileStore } from '../../src/upstream/credential-files.js';
import {
  OAuthRefreshTokenProvider,
  SecretStoreFailure,
  type GeCredentialEventSink,
  type GeCredentialMetricsSink,
  type GeCredentialStatus,
  type RefreshLock,
} from '../../src/upstream/oauth-token-provider.js';
import type { CredentialFiles } from '../../src/upstream/credential-files.js';

const CLIENT_ID = 'test-client.apps.googleusercontent.com';
const CLIENT_SECRET = 'GOCSPX-synthetic-not-real';
const REFRESH_V1 = '1//0synthetic-refresh-v1';
const REFRESH_V2 = '1//0synthetic-refresh-v2';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';

interface Harness {
  provider: OAuthRefreshTokenProvider;
  now: () => number;
  advance(ms: number): void;
  setFiles(files: CredentialFiles | null): void;
  tokenRequests(): Array<{ body: Record<string, string> }>;
  /** 预设下一次 token 端点响应（缺省 200 成功，3600 秒）。 */
  enqueueTokenResponse(response: { status: number; body: unknown } | { throw: Error }): void;
  events: CredentialLifecycleEvent[];
  metrics: {
    refresh: string[];
    states: GeCredentialState[];
    expires: number[];
    failures: number[];
  };
  scheduledTimers(): Array<{ delay: number; fire(): void }>;
  /** 历次调度的 delay（含被取消的），验证退避指数进位用。 */
  allScheduledDelays(): number[];
  writerCalls: Array<{ old: string; next: string; annotations: Record<string, string> }>;
  setWriterResult(fn: () => Promise<'updated' | 'unchanged'>): void;
}

function successBody(accessToken: string, expiresIn = 3600, refreshToken?: string): unknown {
  return {
    access_token: accessToken,
    expires_in: expiresIn,
    ...(refreshToken !== undefined ? { refresh_token: refreshToken } : {}),
  };
}

function createHarness(options: {
  writer?: () => Promise<'updated' | 'unchanged'>;
  lock?: Pick<RefreshLock, 'acquire' | 'release'>;
  proactiveTimer?: boolean;
} = {}): Harness {
  let now = 1_000_000;
  let files: CredentialFiles | null = {
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    refreshToken: REFRESH_V1,
  };
  const fetchCalls: Array<{ body: Record<string, string> }> = [];
  const pending: Array<{ status: number; body: unknown } | { throw: Error }> = [];
  const events: CredentialLifecycleEvent[] = [];
  const metrics = {
    refresh: [] as string[],
    states: [] as GeCredentialState[],
    expires: [] as number[],
    failures: [] as number[],
  };
  const timers: Array<{ delay: number; fn: () => void; cancelled: boolean }> = [];
  const scheduledDelays: number[] = [];
  const writerCalls: Harness['writerCalls'] = [];
  let writerResult = options.writer ?? (async () => 'updated' as const);

  const metricsSink: GeCredentialMetricsSink = {
    recordRefresh: (result) => metrics.refresh.push(result),
    recordState: (state) => metrics.states.push(state),
    recordExpiresInSeconds: (seconds) => metrics.expires.push(seconds),
    recordConsecutiveFailures: (count) => metrics.failures.push(count),
  };
  const eventSink: GeCredentialEventSink = (event) => events.push(event);

  const provider = new OAuthRefreshTokenProvider({
    now: () => now,
    readCredentials: async () => files,
    fetchImpl: async (_input, init) => {
      const params = new URLSearchParams(init?.body?.toString() ?? '');
      fetchCalls.push({ body: Object.fromEntries(params) });
      const next = pending.shift();
      if (next !== undefined && 'throw' in next) throw next.throw;
      if (next !== undefined) {
        return new Response(typeof next.body === 'string' ? next.body : JSON.stringify(next.body), {
          status: next.status,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify(successBody('ya29.synthetic-access-token')), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
    tokenUrl: TOKEN_URL,
    refreshSkewSeconds: 300,
    refreshTimeoutMs: 10_000,
    backoffBaseMs: 1_000,
    backoffMaxMs: 300_000,
    invalidGrantRetryMs: 600_000,
    // 缺省回写器=记录桩（记录前后值，缺省返回 updated）。
    writer: {
      compareAndUpdateRefreshToken: async (oldT, newT, annotations) => {
        writerCalls.push({ old: oldT, next: newT, annotations });
        return await writerResult();
      },
    },
    lock: options.lock ?? null,
    events: eventSink,
    metrics: metricsSink,
    identityId: 'test-identity',
    secretRef: { namespace: 'jupiter', name: 'assistant-adapter-ge-oauth' },
    random: () => 0, // 抖动恒 0，退避窗口可精确断言。
    scheduleAt: (delay, fn) => {
      const entry = { delay, fn, cancelled: false };
      timers.push(entry);
      scheduledDelays.push(delay);
      return () => {
        entry.cancelled = true;
      };
    },
    newAttemptId: () => 'att_123e4567-e89b-42d3-a456-426614174000',
    ...(options.proactiveTimer !== undefined ? { proactiveTimer: options.proactiveTimer } : {}),
  });

  return {
    provider,
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
    setFiles: (next: CredentialFiles | null) => {
      files = next;
    },
    tokenRequests: () => fetchCalls,
    enqueueTokenResponse: (response) => pending.push(response),
    events,
    metrics,
    scheduledTimers: () =>
      timers.filter((t) => !t.cancelled).map((t) => ({ delay: t.delay, fire: () => t.fn() })),
    allScheduledDelays: () => scheduledDelays,
    writerCalls,
    setWriterResult: (fn) => {
      writerResult = fn;
    },
  };
}

async function expectCredentialMissing(promise: Promise<string>): Promise<void> {
  try {
    await promise;
  } catch (error) {
    expect((error as Error).name).toBe('MissingCredentialError');
    return;
  }
  throw new Error('expected MissingCredentialError');
}

describe('OAuthRefreshTokenProvider 到期检查与主动刷新（tasks 2.1）', () => {
  it('cold → active：首次取令牌触发一次刷新并返回新 access token', async () => {
    const h = createHarness();

    const token = await h.provider.getBearerToken();

    expect(token).toBe('ya29.synthetic-access-token');
    expect(h.tokenRequests()).toHaveLength(1);
    expect(h.metrics.states.at(-1)).toBe('active');
    expect(h.metrics.refresh).toEqual(['success']);
    // 刷新成功后挂主动刷新定时器：3600s - 300s 提前量。
    expect(h.scheduledTimers()).toHaveLength(1);
    expect(h.scheduledTimers()[0]!.delay).toBe(3300 * 1000);
  });

  it('token 请求体是标准 refresh grant 表单，含三凭据字段', async () => {
    const h = createHarness();
    await h.provider.getBearerToken();

    const body = h.tokenRequests()[0]!.body;
    expect(body['grant_type']).toBe('refresh_token');
    expect(body['client_id']).toBe(CLIENT_ID);
    expect(body['client_secret']).toBe(CLIENT_SECRET);
    expect(body['refresh_token']).toBe(REFRESH_V1);
  });

  it('未到提前量不刷新：直接返回缓存令牌，零网络请求零指标', async () => {
    const h = createHarness();
    await h.provider.getBearerToken();
    h.advance(1000 * 60); // 距到期还远。

    const token = await h.provider.getBearerToken();

    expect(token).toBe('ya29.synthetic-access-token');
    expect(h.tokenRequests()).toHaveLength(1); // 仍只有首次那次。
    expect(h.metrics.refresh).toHaveLength(1);
  });

  it('剩余有效期低于提前量 → 下一次取令牌触发刷新', async () => {
    const h = createHarness();
    h.enqueueTokenResponse({ status: 200, body: successBody('ya29.synthetic-access-token') });
    await h.provider.getBearerToken();
    h.advance(3300 * 1000); // 恰好越过提前量线（剩 300 秒）。
    h.enqueueTokenResponse({ status: 200, body: successBody('ya29.synthetic-second-token') });

    const token = await h.provider.getBearerToken();

    expect(token).toBe('ya29.synthetic-second-token');
    expect(h.tokenRequests()).toHaveLength(2);
  });

  it('主动刷新定时器触发后台刷新；close() 撤销定时器', async () => {
    const h = createHarness();
    await h.provider.getBearerToken();
    expect(h.scheduledTimers()).toHaveLength(1);

    h.advance(3300 * 1000);
    h.enqueueTokenResponse({ status: 200, body: successBody('ya29.synthetic-proactive-token') });
    h.scheduledTimers()[0]!.fire();
    // 单飞在微任务里完成：await 一次事件循环。
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(h.tokenRequests()).toHaveLength(2);
    expect(h.provider.status().expiresInSeconds).toBeGreaterThan(3000);

    h.provider.close();
    expect(h.provider.hasScheduledTimers()).toBe(false);
  });

  it('凭据从未就位 → credential_missing（unconfigured），不发无凭证请求', async () => {
    const h = createHarness();
    h.setFiles(null);

    await expectCredentialMissing(h.provider.getBearerToken());
    expect(h.tokenRequests()).toHaveLength(0);
    expect(h.provider.status().state).toBe('unconfigured');
  });
});

describe('并发单飞（tasks 2.2 spec「并发刷新单飞」）', () => {
  it('十个并发取令牌只产生一次 token 请求，全部拿到同一枚新令牌', async () => {
    const h = createHarness();

    const tokens = await Promise.all(Array.from({ length: 10 }, () => h.provider.getBearerToken()));

    expect(h.tokenRequests()).toHaveLength(1);
    expect(new Set(tokens).size).toBe(1);
    expect(tokens[0]).toBe('ya29.synthetic-access-token');
  });
});

describe('可重试失败退避与旧令牌服务（tasks 2.2 / design D6）', () => {
  it('5xx：退避窗口按 base*2^n 调度；窗口内旧令牌仍有效则继续服务', async () => {
    const h = createHarness();
    await h.provider.getBearerToken(); // 令牌 3600 秒。
    h.advance(3300 * 1000); // 进入提前量区间。
    h.enqueueTokenResponse({ status: 500, body: { error: 'server_error' } });
    await h.provider.getBearerToken(); // 触发失败一次。

    expect(h.metrics.refresh.at(-1)).toBe('http_5xx');
    expect(h.metrics.failures.at(-1)).toBe(1);
    expect(h.provider.status().state).toBe('refresh_failing');
    // 退避 1s*2^0=1000ms（抖动 0）。
    expect(h.scheduledTimers().at(-1)!.delay).toBe(1000);
    // 旧令牌尚未真过期（剩 300 秒）：继续服务旧值。
    expect(await h.provider.getBearerToken()).toBe('ya29.synthetic-access-token');
    expect(h.tokenRequests()).toHaveLength(2); // 窗口内没有第三发。
  });

  it('连续失败退避指数进位，封顶 backoffMaxMs；窗口过后重试放行', async () => {
    const h = createHarness();
    await h.provider.getBearerToken();
    h.advance(3300 * 1000);

    h.enqueueTokenResponse({ status: 500, body: {} });
    await h.provider.getBearerToken();
    h.advance(1000);
    h.enqueueTokenResponse({ status: 500, body: {} });
    await h.provider.getBearerToken();

    // 第一次 1000ms、第二次 2000ms（抖动 0），指数进位。
    expect(h.allScheduledDelays()).toEqual([3300 * 1000, 1000, 2000]);

    h.advance(600_000);
    h.enqueueTokenResponse({ status: 500, body: {} });
    // 第三次尝试时令牌已硬过期（3901s > 3600s）：仍 fail-closed，但端点照打、指标照记。
    await expectCredentialUnavailable(h.provider.getBearerToken());
    expect(h.metrics.refresh.filter((r) => r === 'http_5xx')).toHaveLength(3);
  });

  it('网络错误与超时归类 network/timeout；429 单列 http_429', async () => {
    const h = createHarness({ proactiveTimer: false });
    await h.provider.getBearerToken();
    h.advance(3600 * 1000); // 硬过期。

    h.enqueueTokenResponse({ throw: Object.assign(new Error('econnrefused'), { name: 'Error' }) });
    await expectCredentialUnavailable(h.provider.getBearerToken());
    expect(h.metrics.refresh.at(-1)).toBe('network');

    h.advance(2000);
    h.enqueueTokenResponse({ throw: Object.assign(new Error('timeout'), { name: 'TimeoutError' }) });
    await expectCredentialUnavailable(h.provider.getBearerToken());
    expect(h.metrics.refresh.at(-1)).toBe('timeout');

    h.advance(4000);
    h.enqueueTokenResponse({ status: 429, body: { error: 'rate_limit_exceeded' } });
    await expectCredentialUnavailable(h.provider.getBearerToken());
    expect(h.metrics.refresh.at(-1)).toBe('http_429');
  });

  it('200 但响应体缺 expires_in：按可重试失败退避（network/invalid_response）', async () => {
    const h = createHarness({ proactiveTimer: false });
    h.enqueueTokenResponse({ status: 200, body: { access_token: 'ya29.x' } });

    await expectCredentialUnavailable(h.provider.getBearerToken());

    expect(h.metrics.refresh.at(-1)).toBe('network');
    expect(h.events.at(-1)?.reason_code).toBe('network_error');
  });

  it('旧令牌过期且刷新持续失败 → fail-closed：RefreshUnavailableError（对外 503，retryable）', async () => {
    const h = createHarness({ proactiveTimer: false });
    h.enqueueTokenResponse({ status: 200, body: successBody('ya29.first') });
    await h.provider.getBearerToken();
    h.advance(3600 * 1000);
    h.enqueueTokenResponse({ status: 500, body: {} });

    await expectCredentialUnavailable(h.provider.getBearerToken());
    // 过期令牌的剩余秒数如实归零（revoked_local 擦除内存后才为 null）。
    expect(h.provider.status().expiresInSeconds).toBe(0);
  });
});

async function expectCredentialUnavailable(promise: Promise<string>): Promise<void> {
  try {
    await promise;
  } catch (error) {
    expect((error as Error).name).toBe('RefreshUnavailableError');
    return;
  }
  throw new Error('expected RefreshUnavailableError');
}

describe('invalid_grant 失效态（tasks 2.2/2.3 / design D6）', () => {
  it('400 invalid_grant → 独立失效态、慢探测 600s、事件与指标就位、无秒级重试风暴', async () => {
    const h = createHarness();
    await h.provider.getBearerToken();
    h.advance(3600 * 1000);
    h.enqueueTokenResponse({ status: 400, body: { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' } });

    await expectCredentialUnavailable(h.provider.getBearerToken());

    expect(h.provider.status().state).toBe('invalid_grant');
    expect(h.metrics.refresh.at(-1)).toBe('invalid_grant');
    expect(h.events.at(-1)?.action).toBe('invalid_grant');
    // 慢探测定时器是 600s，不是秒级退避。
    expect(h.scheduledTimers().at(-1)!.delay).toBe(600_000);

    // 窗口内反复取令牌：不打端点（无重试风暴），过期令牌不外发 → fail-closed。
    for (let i = 0; i < 5; i += 1) {
      await expectCredentialUnavailable(h.provider.getBearerToken());
    }
    expect(h.tokenRequests()).toHaveLength(2); // 首次成功 + 一次 invalid_grant。
  });

  it('invalid_grant 后凭据文件恢复（重新授权灌新值）→ 恢复刷新链路', async () => {
    const h = createHarness();
    await h.provider.getBearerToken();
    h.advance(3600 * 1000);
    h.enqueueTokenResponse({ status: 400, body: { error: 'invalid_grant' } });
    await expectCredentialUnavailable(h.provider.getBearerToken());
    h.advance(600_000);

    h.setFiles({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, refreshToken: '1//0new-grant-value' });
    h.enqueueTokenResponse({ status: 200, body: successBody('ya29.recovered-token') });
    const token = await h.provider.getBearerToken();

    expect(token).toBe('ya29.recovered-token');
    // 恢复后的刷新用新 refresh_token（invalid_grant 后内存值已在成功路径更新）。
    expect(h.tokenRequests().at(-1)?.body['refresh_token']).toBe('1//0new-grant-value');
  });

  it('400 invalid_client → result 单列，refresh_failing + 慢探测（实现期裁决）', async () => {
    const h = createHarness();
    h.enqueueTokenResponse({ status: 400, body: { error: 'invalid_client' } });

    await expectCredentialUnavailable(h.provider.getBearerToken());

    expect(h.metrics.refresh.at(-1)).toBe('invalid_client');
    expect(h.provider.status().state).toBe('refresh_failing');
    expect(h.events.at(-1)?.reason_code).toBe('invalid_client');
    expect(h.allScheduledDelays().at(-1)).toBe(600_000);
  });
});

describe('refresh_token 轮换与回写（tasks 2.4 / design D5）', () => {
  it('响应带新 refresh_token → 内存立即换新，writer 收到旧→新回写，下轮刷新用新值', async () => {
    const h = createHarness();
    h.enqueueTokenResponse({ status: 200, body: successBody('ya29.rotated-token', 3600, REFRESH_V2) });

    const token = await h.provider.getBearerToken();

    expect(token).toBe('ya29.rotated-token');
    expect(h.writerCalls).toHaveLength(1);
    expect(h.writerCalls[0]).toMatchObject({ old: REFRESH_V1, next: REFRESH_V2 });
    expect(h.writerCalls[0]!.annotations['jupiter/credential-status']).toBe('active');
    expect(h.events.some((e) => e.action === 'token_rotated')).toBe(true);

    // 回写成功后 kubelet 把新值同步进挂载卷（模拟卷同步）。
    h.setFiles({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, refreshToken: REFRESH_V2 });
    h.advance(3300 * 1000);
    h.enqueueTokenResponse({ status: 200, body: successBody('ya29.second-cycle') });
    await h.provider.getBearerToken();
    expect(h.tokenRequests().at(-1)?.body['refresh_token']).toBe(REFRESH_V2);
  });

  it('回写失败 → rotation_persist_failed 事件、内存新值继续服务、退避重试定时器挂起', async () => {
    const h = createHarness({
      writer: async () => {
        throw new SecretStoreFailure('forbidden', 'rbac denied');
      },
    });
    h.enqueueTokenResponse({ status: 200, body: successBody('ya29.rotated-token', 3600, REFRESH_V2) });

    const token = await h.provider.getBearerToken();

    expect(token).toBe('ya29.rotated-token'); // 内存新值不回滚。
    const failEvent = h.events.find((e) => e.action === 'rotation_persist_failed');
    expect(failEvent?.reason_code).toBe('rotation_persist_forbidden');
    // 回写重试定时器挂起（1s 起），close 可撤。
    expect(h.provider.hasScheduledTimers()).toBe(true);

    h.advance(1000);
    h.setWriterResult(async () => 'updated');
    h.scheduledTimers().at(-1)!.fire();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.events.filter((e) => e.action === 'token_rotated')).toHaveLength(1);
  });

  it('回写器收到前后值只读校验：失败路径对 Secret 无 delete/清空调用（接口无该能力）', async () => {
    const h = createHarness({
      writer: async () => {
        throw new SecretStoreFailure('unavailable', 'api down');
      },
    });
    h.enqueueTokenResponse({ status: 200, body: successBody('ya29.t', 3600, REFRESH_V2) });
    await h.provider.getBearerToken();

    // writerCalls 只有 compareAndUpdate（接口层不存在 delete/清空形态）。
    expect(h.writerCalls.every((c) => c.old === REFRESH_V1 && c.next === REFRESH_V2)).toBe(true);
  });
});

describe('吊销 fail-closed（tasks 4.2 spec「不重启也能在缓存周期内阻断」）', () => {
  it('激活后凭据文件消失 → revoked_local、内存令牌擦除、credential_missing、审计事件', async () => {
    const h = createHarness();
    await h.provider.getBearerToken(); // 激活。
    h.advance(60 * 1000);
    h.setFiles(null);
    h.advance(3300 * 1000); // 令牌进入临期，触发刷新路径发现文件消失。

    await expectCredentialMissing(h.provider.getBearerToken());

    expect(h.provider.status().state).toBe('revoked_local');
    expect(h.provider.status().expiresInSeconds).toBeNull();
    expect(h.events.some((e) => e.action === 'credential_revoked_local')).toBe(true);
  });

  it('重新授权灌入新凭据后无需重启恢复服务', async () => {
    const h = createHarness();
    await h.provider.getBearerToken();
    h.setFiles(null);
    h.advance(3600 * 1000);
    await expectCredentialMissing(h.provider.getBearerToken());

    h.setFiles({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, refreshToken: '1//0re-authorized' });
    h.enqueueTokenResponse({ status: 200, body: successBody('ya29.revived') });
    expect(await h.provider.getBearerToken()).toBe('ya29.revived');
  });
});

describe('跨副本锁（tasks 2.5 / design D4）', () => {
  it('持锁副本刷新后释放锁；锁等待采用真实时钟短窗', async () => {
    let acquired = false;
    const lock: RefreshLock = {
      acquire: async () => {
        acquired = true;
        return 'acquired';
      },
      release: async () => {
        acquired = false;
      },
    };
    const provider = new OAuthRefreshTokenProvider(harnessWithLock(lock));
    const token = await provider.getBearerToken();

    expect(token).toBe('ya29.synthetic-access-token');
    expect(acquired).toBe(false); // 已释放。
  });

  it('锁 busy：等待窗内卷里出现轮换值 → 用新值刷新，绝不用旧值并发打端点（spec 不变量）', async () => {
    const files: CredentialFiles = {
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      refreshToken: REFRESH_V1,
    };
    const lock: RefreshLock = {
      acquire: async () => 'busy',
      release: async () => undefined,
    };
    const requests: Array<Record<string, string>> = [];
    const provider = new OAuthRefreshTokenProvider({
      now: Date.now, // 真实时钟：等待窗按真实毫秒流逝。
      readCredentials: async () => files,
      fetchImpl: async (_input, init) => {
        requests.push(Object.fromEntries(new URLSearchParams(init?.body?.toString() ?? '')));
        return new Response(JSON.stringify(successBody('ya29.after-wait')), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
      tokenUrl: TOKEN_URL,
      refreshSkewSeconds: 300,
      refreshTimeoutMs: 10_000,
      backoffBaseMs: 1_000,
      backoffMaxMs: 300_000,
      invalidGrantRetryMs: 600_000,
      writer: null,
      lock,
      events: null,
      metrics: null,
      identityId: 'test-identity',
      secretRef: { namespace: 'jupiter', name: 'assistant-adapter-ge-oauth' },
      lockWaitMs: 40,
      scheduleAt: () => () => undefined,
    });

    // 模拟持锁副本在 10ms 后完成轮换并把新值经卷同步落地。
    setTimeout(() => {
      files.refreshToken = REFRESH_V2;
    }, 10);

    const token = await provider.getBearerToken();

    expect(token).toBe('ya29.after-wait');
    // 不变量断言：全部请求都用 REFRESH_V2（等待后采纳的卷值），从不并发用旧值。
    expect(requests.length).toBeGreaterThan(0);
    for (const body of requests) {
      expect(body['refresh_token']).toBe(REFRESH_V2);
    }
  });

  it('锁 busy 且等待超时无新值 → 只读刷新继续服务（不回写）', async () => {
    const files: CredentialFiles = {
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      refreshToken: REFRESH_V1,
    };
    const lock: RefreshLock = {
      acquire: async () => 'busy',
      release: async () => undefined,
    };
    const writerCalls: string[] = [];
    const provider = new OAuthRefreshTokenProvider({
      now: Date.now,
      readCredentials: async () => files,
      fetchImpl: async () =>
        new Response(JSON.stringify(successBody('ya29.readonly')), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      tokenUrl: TOKEN_URL,
      refreshSkewSeconds: 300,
      refreshTimeoutMs: 10_000,
      backoffBaseMs: 1_000,
      backoffMaxMs: 300_000,
      invalidGrantRetryMs: 600_000,
      writer: {
        compareAndUpdateRefreshToken: async () => {
          writerCalls.push('called');
          return 'updated';
        },
      },
      lock,
      events: null,
      metrics: null,
      identityId: 'test-identity',
      secretRef: { namespace: 'jupiter', name: 'assistant-adapter-ge-oauth' },
      lockWaitMs: 30,
      scheduleAt: () => () => undefined,
    });

    const token = await provider.getBearerToken();

    expect(token).toBe('ya29.readonly');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(writerCalls).toHaveLength(0); // 非持锁副本不回写。
  });

  it('Redis 锁故障 → 降级放行刷新（回写侧 CAS 兜底），服务不中断', async () => {
    const lock: RefreshLock = {
      acquire: async () => {
        throw new Error('redis down');
      },
      release: async () => undefined,
    };
    const provider = new OAuthRefreshTokenProvider(harnessWithLock(lock));

    await expect(provider.getBearerToken()).resolves.toBe('ya29.synthetic-access-token');
  });
});

function harnessWithLock(lock: RefreshLock) {
  return {
    now: Date.now,
    readCredentials: async () => ({
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      refreshToken: REFRESH_V1,
    }),
    fetchImpl: async () =>
      new Response(JSON.stringify(successBody('ya29.synthetic-access-token')), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    tokenUrl: TOKEN_URL,
    refreshSkewSeconds: 300,
    refreshTimeoutMs: 10_000,
    backoffBaseMs: 1_000,
    backoffMaxMs: 300_000,
    invalidGrantRetryMs: 600_000,
    writer: null,
    lock,
    events: null,
    metrics: null,
    identityId: 'test-identity',
    secretRef: { namespace: 'jupiter', name: 'assistant-adapter-ge-oauth' },
    scheduleAt: () => () => undefined,
  };
}

describe('审计事件契约与红线（tasks 2.3）', () => {
  it('全部事件通过 contracts schema，且事件对象不含任何令牌/secret 值', async () => {
    const h = createHarness({
      writer: async () => {
        throw new SecretStoreFailure('forbidden', 'rbac denied');
      },
    });
    h.enqueueTokenResponse({ status: 200, body: successBody('ya29.t', 3600, REFRESH_V2) });
    await h.provider.getBearerToken();
    h.advance(3600 * 1000);
    h.enqueueTokenResponse({ status: 500, body: {} });
    await expectCredentialUnavailable(h.provider.getBearerToken());
    h.setFiles(null);
    h.advance(3600 * 1000);
    await expectCredentialMissing(h.provider.getBearerToken());

    expect(h.events.length).toBeGreaterThanOrEqual(3);
    for (const event of h.events) {
      expect(credentialLifecycleEventSchema.safeParse(event).success, event.action).toBe(true);
    }
    const serialized = JSON.stringify(h.events);
    expect(serialized).not.toContain('ya29.');
    expect(serialized).not.toContain(REFRESH_V1);
    expect(serialized).not.toContain(REFRESH_V2);
    expect(serialized).not.toContain(CLIENT_SECRET);
  });

  it('状态快照与指标不含令牌值', async () => {
    const h = createHarness();
    await h.provider.getBearerToken();

    const status: GeCredentialStatus = h.provider.status();
    expect(JSON.stringify(status)).not.toContain('ya29.');
    expect(JSON.stringify(h.metrics)).not.toContain('ya29.');
    expect(status.expiresInSeconds).toBeGreaterThan(3500);
  });
});
