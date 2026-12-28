import { describe, expect, it } from 'vitest';

import {
  buildIdentityInflightKey,
  buildIdentityRateLimitKey,
  buildIdentityStateKey,
  buildPodHeartbeatKey,
  buildStickyKey,
  computeSessionDigest,
  parseIdentityKey,
  parsePodHeartbeatKey,
  parseStickyKey,
} from '../src/session-keys.js';

const CALLER = 'newapi-jiujiang';
const IDENTITY = 'agy-pool-001';
const DIGEST = computeSessionDigest(['session-abc']);

describe('会话摘要', () => {
  it('同一输入摘要一致，产出 32 位十六进制', () => {
    expect(computeSessionDigest(['session-abc'])).toBe(DIGEST);
    expect(DIGEST).toMatch(/^[0-9a-f]{32}$/);
  });

  it('不同输入摘要不同，多段输入按序参与', () => {
    expect(computeSessionDigest(['session-abc', 'extra'])).not.toBe(DIGEST);
    expect(computeSessionDigest(['extra', 'session-abc'])).not.toBe(computeSessionDigest(['session-abc', 'extra']));
  });
});

describe('会话粘滞键', () => {
  it('构造后解析往返一致', () => {
    const key = buildStickyKey(CALLER, DIGEST);
    expect(key).toBe(`sticky:${CALLER}:${DIGEST}`);
    expect(parseStickyKey(key)).toEqual({ callerId: CALLER, sessionDigest: DIGEST });
  });

  it('非法字段构造失败：注入分隔符、空串、超长', () => {
    expect(() => buildStickyKey('newapi:jj', DIGEST)).toThrow();
    expect(() => buildStickyKey('', DIGEST)).toThrow();
    expect(() => buildStickyKey('a'.repeat(65), DIGEST)).toThrow();
    expect(() => buildStickyKey(CALLER, 'zzzz')).toThrow();
    expect(() => buildStickyKey(CALLER, '0'.repeat(31))).toThrow();
  });

  it('结构残缺或段非法的键解析返回 undefined', () => {
    expect(parseStickyKey('sticky:only-two')).toBeUndefined();
    expect(parseStickyKey(`sticky:${CALLER}:${DIGEST}:extra`)).toBeUndefined();
    expect(parseStickyKey(`other:${CALLER}:${DIGEST}`)).toBeUndefined();
    expect(parseStickyKey(`sticky:${CALLER}:nothex`)).toBeUndefined();
  });
});

describe('身份缓存键', () => {
  it('三类身份键构造与解析往返一致', () => {
    const stateKey = buildIdentityStateKey(IDENTITY);
    const inflightKey = buildIdentityInflightKey(IDENTITY);
    const rateKey = buildIdentityRateLimitKey(IDENTITY);
    expect(parseIdentityKey(stateKey)).toEqual({ identityId: IDENTITY, kind: 'state' });
    expect(parseIdentityKey(inflightKey)).toEqual({ identityId: IDENTITY, kind: 'inflight' });
    expect(parseIdentityKey(rateKey)).toEqual({ identityId: IDENTITY, kind: 'rate429' });
  });

  it('非法身份标识构造失败，未知用途段解析返回 undefined', () => {
    expect(() => buildIdentityStateKey('agy:001')).toThrow();
    expect(parseIdentityKey(`identity:${IDENTITY}:unknown`)).toBeUndefined();
    expect(parseIdentityKey('identity:only-two')).toBeUndefined();
  });
});

describe('副本心跳键（harden-dispatch-state-machine tasks 1.2）', () => {
  const POD = 'seat-router-7f3c';

  it('构造后解析往返一致，第三段固定 heartbeat', () => {
    const key = buildPodHeartbeatKey(POD);
    expect(key).toBe(`pod:${POD}:heartbeat`);
    expect(parsePodHeartbeatKey(key)).toEqual({ podId: POD });
  });

  it('非法 Pod 标识构造失败：注入分隔符、空串、超长', () => {
    expect(() => buildPodHeartbeatKey('pod:bad')).toThrow();
    expect(() => buildPodHeartbeatKey('')).toThrow();
    expect(() => buildPodHeartbeatKey('p'.repeat(65))).toThrow();
  });

  it('结构残缺或段非法的键解析返回 undefined', () => {
    expect(parsePodHeartbeatKey('pod:only-two')).toBeUndefined();
    expect(parsePodHeartbeatKey(`pod:${POD}:other`)).toBeUndefined();
    expect(parsePodHeartbeatKey(`other:${POD}:heartbeat`)).toBeUndefined();
    expect(parsePodHeartbeatKey(`pod:${POD}:heartbeat:extra`)).toBeUndefined();
    expect(parsePodHeartbeatKey('pod:pod:bad:heartbeat')).toBeUndefined();
  });
});
