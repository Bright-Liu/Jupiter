import type { CapacityData } from '../../api/index.js';
import { registerMock } from '../../api/index.js';

/** 容量与弹性页 fixtures：控制卡、压力与 SLA、日池统计、判定表、排空与变更记录。 */
export const CAPACITY: CapacityData = {
  controls: {
    activeTarget: 32,
    hardCap: 200,
    hourlyLoginLimit: 60,
    loggedInThisHour: 12,
    loginFailed: 0,
    stepAndCooldown: '+4 / 5m',
  },
  suggestion: {
    headline: '建议：激活身份 +4，从 32 调到 36，暂不需要加 Pod。',
    basis:
      '依据：排队 4 个新会话，dispatch_wait p95 = 6.2s 超过 5 秒并持续 3 分钟；现有身份可派单余量仅 2，暖空闲 1。上游 5xx 与配额类 429 无异常，储备充足，本小时登入额度足够。',
  },
  pressure: [
    { value: '4', sub: '排队中的新会话 · 上限等待 30s', numTone: 'warn' },
    { value: '6.2s', sub: '派单等待 p95 · 阈值 5s', numTone: 'warn' },
    { value: '82%', sub: '槽位并发利用率 · 在途 59 / 上限 72' },
    { value: '2.8s', sub: '首分片 TTFT p95 · 目标 < 3s' },
    { value: '99.4%', sub: '续接请求粘滞保持率 · 目标 ≥ 99.5%', numTone: 'ok' },
    { value: '76%', sub: '缓存 token 占比 · 基线 78%，下降 2pp' },
    { value: '0.6%', sub: '会话重建率 · 基线待 E7 建立' },
    { value: '5.8 次/槽位/日', sub: '身份周转率 · 平均在岗 2.4h' },
  ],
  dailyPoolStats: [
    { value: '24', sub: '日池活跃身份 · 今日需求 2,160 次' },
    { value: '90 次/身份', sub: '今日均值 · 上限 120（均衡目标）' },
    { value: '25%', sub: '当日耗尽占比 6/24 · 次日自动恢复', numTone: 'warn' },
    { value: '1.8', sub: '跨账使用分布 P90 / P50 · 均衡目标 ≤ 2.0' },
  ],
  adjustRules: [
    { signal: '排队深度', current: '4', currentTone: 'warn', scaleUp: '> 0', scaleDown: '= 0', duration: '扩容 3m / 缩容 20m', action: '触发扩容', actionTone: 'cool' },
    { signal: '派单等待 p95', current: '6.2s', currentTone: 'warn', scaleUp: '> 5s', scaleDown: '正常', duration: '3m / 20m', action: '触发扩容', actionTone: 'cool' },
    { signal: '槽位并发利用率', current: '82%', scaleUp: '> 80% 且暖空闲不足', scaleDown: '< 30%', duration: '3m / 20m', action: '辅助证据', actionTone: 'cool' },
    { signal: '首分片 TTFT p95', current: '2.8s', scaleUp: '恶化时辅助判断', scaleDown: '正常', duration: '同上', action: '未越线', actionTone: 'warm' },
    { signal: '上游 5xx / 配额 429', current: '0 / 2', scaleUp: '异常升高时停止扩缩容，先按上游故障处理', scaleDown: '', duration: '5m', action: '正常', actionTone: 'warm' },
    { signal: '粘滞保持率', current: '99.4%', scaleUp: '—', scaleDown: '< 99.5% 停止缩容', duration: '15m', action: '低于目标，禁止缩容', actionTone: 'cool' },
    { signal: '缓存 token 占比', current: '76%', scaleUp: '—', scaleDown: '较基线下降 > 5pp 停止缩容', duration: '15m', action: '未触发', actionTone: 'warm' },
    { signal: '可登入储备', current: '3,842', scaleUp: '不足一个步长时停止', scaleDown: '—', duration: '实时', action: '充足', actionTone: 'warm' },
  ],
  draining: [
    { identity: 'seat-0155', inflight: 0, stickyBindings: 0, status: '待退出', statusTone: 'warm', canExit: true },
    { identity: 'seat-0162', inflight: 1, stickyBindings: 3, status: 'draining · 等回合结束', statusTone: 'cool', canExit: false },
    { identity: 'seat-0170', inflight: 0, stickyBindings: 2, status: '等绑定过期', statusTone: 'cool', canExit: false },
  ],
  changeLog: [
    { time: '13:40', trigger: '人工', change: 'active 28 → 32', sessionImpact: '只接新会话，0 迁移', result: '4 个已就绪', resultTone: 'warm' },
    { time: '11:15', trigger: '低负载 20m', change: 'active 30 → 28', sessionImpact: '退出 2 个无绑定身份', result: '完成', resultTone: 'warm' },
    { time: '10:02', trigger: 'Pod 内存 84%', change: 'Pod 3 → 3，申请未通过', sessionImpact: '无', result: '等待集群资源', resultTone: 'frozen' },
  ],
};

registerMock('capacity', async () => CAPACITY);
