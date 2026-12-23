import type { OverviewData } from '../../api/index.js';
import { registerMock } from '../../api/index.js';

/**
 * 总览页 fixtures（假数据，形态对齐原型 tab-overview）。
 * 数字为演示值；生产接线后由聚合 API 提供。
 */
export const OVERVIEW: OverviewData = {
  runShape: {
    reserve: 3842,
    active: 32,
    slots: 36,
    cooldown: 118,
    frozen: 1,
    dailyActive: 24,
    dailyExhausted: 6,
  },
  keyNumbers: [
    { value: '32 / 36', sub: '激活身份 / 物理槽位，当前建议 +4' },
    { value: '3,842', sub: '储备身份数，按当前消耗可撑 6.2 天', numTone: 'warn' },
    { value: '5.8 次/天', sub: '槽位周转率，每槽位每天换 5.8 个身份' },
    { value: '2.4 小时', sub: '身份平均在岗时长（用满一周额度所需）' },
  ],
  forecast: [
    { label: '今', covered: true, today: true },
    { label: '+1', covered: true, today: false },
    { label: '+2', covered: true, today: false },
    { label: '+3', covered: true, today: false },
    { label: '+4', covered: true, today: false },
    { label: '+5', covered: true, today: false },
    { label: '+6', covered: true, today: false },
    { label: '+7', covered: false, today: false },
    { label: '+8', covered: false, today: false },
    { label: '+9', covered: false, today: false },
    { label: '+10', covered: false, today: false },
    { label: '+11', covered: false, today: false },
    { label: '+12', covered: false, today: false },
    { label: '+13', covered: false, today: false },
  ],
  podRows: [
    { pod: 'seat-agent-7c9f', slots: 12, busy: 6, warm: 4, cold: 2, rateLimited: 0, memory: '5.1 / 8 GB' },
    { pod: 'seat-agent-7d2k', slots: 12, busy: 5, warm: 5, cold: 1, rateLimited: 1, memory: '5.4 / 8 GB' },
    { pod: 'seat-agent-7m4x', slots: 12, busy: 7, warm: 3, cold: 2, rateLimited: 0, memory: '5.8 / 8 GB' },
  ],
  admission: [
    { code: 'E1', content: 'Linux 容器跑 agy：登录 / 隔离 / 代理', status: '无账号部分完成', tone: 'cool' },
    { code: 'E2', content: '通道一身份归因', status: '已完成', tone: 'warm' },
    { code: 'E3', content: '配额口径与 agy -p /usage，调度策略前置', status: '待执行 · 最高优先', tone: 'busy' },
    { code: 'E5', content: 'streamAssist v1 与 v1alpha 对照', status: '已完成', tone: 'warm' },
    { code: 'E4, E6, E7', content: '限速 / New API 渠道接入 / 协议一致性', status: '待执行', tone: 'cold' },
  ],
};

registerMock('overview', async () => OVERVIEW);
