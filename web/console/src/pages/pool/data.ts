import type { IdentityState } from '@jupiter/contracts';

import type { PoolData } from '../../api/index.js';
import { registerMock } from '../../api/index.js';

/**
 * 坐席池页 fixtures（假数据，形态对齐原型 tab-pool 六子视图）。
 * 身份状态一律用 contracts 七态枚举值，展示名取 IDENTITY_STATE_LABELS。
 */

/** 原型在岗列表 6 行 + 补充演示行，保证分页可翻页。 */
const ACTIVE_BASE: PoolData['active'] = [
  { id: 'seat-0187', pod: '7c9f', slot: '03', state: 'busy', weekUsedUsd: 6.92, weekCapUsd: 7.5, hourlyBucketKnown: false, durationMinutes: 134, sessions: 1, rate429: 0, verdict: '预警 B', verdictTone: 'cd', action: 'swap' },
  { id: 'seat-0203', pod: '7c9f', slot: '07', state: 'busy', weekUsedUsd: 7.5, weekCapUsd: 7.5, hourlyBucketKnown: false, durationMinutes: 151, sessions: 0, rate429: 0, verdict: '用完 A', verdictTone: 'frozen', action: 'wait-exit' },
  { id: 'seat-0211', pod: '7d2k', slot: '01', state: 'warm_idle', weekUsedUsd: 5.1, weekCapUsd: 7.5, hourlyBucketKnown: false, durationMinutes: 62, sessions: 2, rate429: 0, verdict: '正常', verdictTone: 'cold', action: 'swap' },
  { id: 'seat-0219', pod: '7d2k', slot: '05', state: 'warm_idle', weekUsedUsd: 2.3, weekCapUsd: 7.5, hourlyBucketKnown: false, durationMinutes: 48, sessions: 0, rate429: 0, verdict: '正常', verdictTone: 'cold', action: 'swap' },
  { id: 'seat-0234', pod: '7m4x', slot: '09', state: 'rate_limited', weekUsedUsd: 4.8, weekCapUsd: 7.5, hourlyBucketKnown: false, durationMinutes: 100, sessions: 0, rate429: 2, verdict: '冷却 8m', verdictTone: 'cold', action: 'release' },
  { id: 'seat-0240', pod: '7m4x', slot: '11', state: 'cold', weekUsedUsd: 0, weekCapUsd: 7.5, hourlyBucketKnown: false, durationMinutes: 6, sessions: 0, rate429: 0, verdict: '刚登入', verdictTone: 'cold', action: 'swap' },
];

function extraActive(count: number): PoolData['active'] {
  const states: IdentityState[] = ['busy', 'warm_idle', 'cold'];
  return Array.from({ length: count }, (_, i) => {
    const used = Math.round((1 + (i % 6)) * 1.1 * 100) / 100;
    return {
      id: `seat-0${250 + i}`,
      pod: ['7c9f', '7d2k', '7m4x'][i % 3],
      slot: String(1 + (i % 12)).padStart(2, '0'),
      state: states[i % 3],
      weekUsedUsd: used,
      weekCapUsd: 7.5,
      hourlyBucketKnown: false,
      durationMinutes: 15 + i * 7,
      sessions: i % 3,
      rate429: i % 4 === 0 ? 1 : 0,
      verdict: '正常',
      verdictTone: 'cold' as const,
      action: 'swap' as const,
    };
  });
}

const DAILY_BASE: PoolData['dailyPool'] = [
  { id: 'seat-u011', used: 87, cap: 120, sessions: 3, rate429: 0, status: '可用', statusTone: 'warm', recovery: '—' },
  { id: 'seat-u014', used: 54, cap: 120, sessions: 2, rate429: 0, status: '可用', statusTone: 'warm', recovery: '—' },
  { id: 'seat-u019', used: 96, cap: 120, sessions: 2, rate429: 0, status: '可用', statusTone: 'warm', recovery: '—' },
  { id: 'seat-u023', used: 120, cap: 120, sessions: 1, rate429: 0, status: '当日耗尽', statusTone: 'frozen', recovery: '次日 00:00' },
  { id: 'seat-u027', used: 120, cap: 120, sessions: 0, rate429: 0, status: '当日耗尽', statusTone: 'frozen', recovery: '次日 00:00' },
  { id: 'seat-u031', used: 33, cap: 120, sessions: 1, rate429: 1, status: '限速冷却 6m', statusTone: 'cool', recovery: '约 4m 后' },
];

function extraDaily(count: number): PoolData['dailyPool'] {
  return Array.from({ length: count }, (_, i) => {
    const used = 10 + i * 9;
    const exhausted = used >= 120;
    return {
      id: `seat-u0${40 + i}`,
      used: Math.min(used, 120),
      cap: 120,
      sessions: i % 2,
      rate429: 0,
      status: exhausted ? '当日耗尽' : '可用',
      statusTone: exhausted ? ('frozen' as const) : ('warm' as const),
      recovery: exhausted ? '次日 00:00' : '—',
    };
  });
}

const RESERVE_BASE: PoolData['reserve'] = [
  { id: 'seat-0301', kind: '专用服务账号', dept: '平台组', licenseExpiry: '2027-01-15', licenseExpiring: false, lastCooldownEnd: '从未登入', exhaustedCycles: 0, warmup: '通过', warmupTone: 'warm', tags: ['首批'] },
  { id: 'seat-0302', kind: '专用服务账号', dept: '平台组', licenseExpiry: '2027-01-15', licenseExpiring: false, lastCooldownEnd: '从未登入', exhaustedCycles: 0, warmup: '通过', warmupTone: 'warm', tags: ['首批'] },
  { id: 'seat-0104', kind: '专用服务账号', dept: '数据组', licenseExpiry: '2027-01-15', licenseExpiring: false, lastCooldownEnd: '12-22 09:00', exhaustedCycles: 1, warmup: '通过', warmupTone: 'warm', tags: [] },
  { id: 'seat-0112', kind: '员工自愿坐席', dept: '搜索组', licenseExpiry: '2027-03-01', licenseExpiring: false, lastCooldownEnd: '12-22 09:00', exhaustedCycles: 1, warmup: '待验证', warmupTone: 'cool', tags: ['自愿'] },
  { id: 'seat-0088', kind: '专用服务账号', dept: '平台组', licenseExpiry: '2027-01-02', licenseExpiring: true, lastCooldownEnd: '12-21 14:00', exhaustedCycles: 3, warmup: '失败：许可', warmupTone: 'frozen', tags: ['许可将到期'] },
];

function extraReserve(count: number): PoolData['reserve'] {
  return Array.from({ length: count }, (_, i) => ({
    id: `seat-03${String(10 + i).padStart(2, '0')}`,
    kind: i % 4 === 0 ? '员工自愿坐席' : '专用服务账号',
    dept: ['平台组', '数据组', '搜索组'][i % 3],
    licenseExpiry: '2027-01-15',
    licenseExpiring: false,
    lastCooldownEnd: '从未登入',
    exhaustedCycles: 0,
    warmup: '通过',
    warmupTone: 'warm' as const,
    tags: [],
  }));
}

const COOLDOWN_BASE: PoolData['cooldown'] = [
  { id: 'seat-0091', exitedAt: '14:02', reason: '用完 A', consumedUsd: '$7.50', cooldownUntil: '12-29 09:14', remaining: '6d 19h', cdSource: 'official', status: '等冷却', statusTone: 'cd' },
  { id: 'seat-0092', exitedAt: '13:47', reason: '用完 C · 429', consumedUsd: '$7.61', cooldownUntil: '12-29 09:14', remaining: '6d 19h', cdSource: 'official', status: '等冷却', statusTone: 'cd' },
  { id: 'seat-0055', exitedAt: '12-21 16:30', reason: '用完 A', consumedUsd: '$7.50', cooldownUntil: '12-28 16:30', remaining: '5d 2h', cdSource: 'fallback', status: '等冷却', statusTone: 'cd' },
  { id: 'seat-0061', exitedAt: '12-15 10:02', reason: '用完 A', consumedUsd: '$7.50', cooldownUntil: '12-22 10:02', remaining: '已到期', cdSource: 'official', status: '预热中', statusTone: 'busy' },
  { id: 'seat-0067', exitedAt: '12-15 11:20', reason: '用完 A', consumedUsd: '$7.50', cooldownUntil: '12-22 11:20', remaining: '已到期', cdSource: 'official', status: '预热通过 → 储备', statusTone: 'warm' },
];

function extraCooldown(count: number): PoolData['cooldown'] {
  return Array.from({ length: count }, (_, i) => ({
    id: `seat-00${70 + i}`,
    exitedAt: `12-${String(15 + (i % 5)).padStart(2, '0')} 0${i % 9}:1${i % 6}`,
    reason: '用完 A',
    consumedUsd: '$7.50',
    cooldownUntil: `12-${String(22 + (i % 6)).padStart(2, '0')} 09:14`,
    remaining: `${3 + (i % 5)}d ${i % 20}h`,
    cdSource: i % 3 === 0 ? ('fallback' as const) : ('official' as const),
    status: '等冷却',
    statusTone: 'cd' as const,
  }));
}

export const POOL: PoolData = {
  active: [...ACTIVE_BASE, ...extraActive(6)],
  dailyPool: [...DAILY_BASE, ...extraDaily(6)],
  reserve: [...RESERVE_BASE, ...extraReserve(7)],
  cooldown: [...COOLDOWN_BASE, ...extraCooldown(7)],
  frozen: [
    { id: 'seat-0031', type: 'tos', triggeredAt: '12-21 22:31', reason: 'TOS_VIOLATION（演练）', credentialVolume: '已删除', googleSession: '已吊销' },
    { id: 'seat-0044', type: 'admin', triggeredAt: '12-20 10:00', reason: '人工停用：许可转移', credentialVolume: '已删除', googleSession: '已吊销' },
  ],
  lifecycle: {
    identityId: 'seat-0104',
    cycles: [
      { period: '第 4 周', loginAt: '12-15 09:02', duration: '2h 20m', consumedUsd: '$7.50', exitReason: '用完 A', cdUntil: '12-22 09:14', warmup: '通过' },
      { period: '第 3 周', loginAt: '12-08 09:01', duration: '2h 45m', consumedUsd: '$7.50', exitReason: '用完 A', cdUntil: '12-15 09:14', warmup: '通过' },
      { period: '第 2 周', loginAt: '12-01 09:03', duration: '2h 10m', consumedUsd: '$7.48', exitReason: '用完 C', cdUntil: '12-08 09:14', warmup: '通过' },
      { period: '第 1 周', loginAt: '11-24 09:00', duration: '3h 05m', consumedUsd: '$7.50', exitReason: '用完 A', cdUntil: '12-01 09:14', warmup: '通过' },
    ],
    cdDistribution: [
      { until: '周二 09:14', count: 118, meaning: '全部落在同一时刻' },
      { until: '其他时刻', count: 0, meaning: '' },
    ],
    uniformCdSignal: true,
  },
};

registerMock('pool', async () => POOL);
