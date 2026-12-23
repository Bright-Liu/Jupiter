import type { PolicyData } from '../../api/index.js';
import { registerMock } from '../../api/index.js';

/** 调度策略页 fixtures：固定参照表 + 派单理由记录列表。 */
export const POLICY: PolicyData = {
  mode: 'rotation',
  rotationParams: [
    ['目标', '全部坐席的额度用满'],
    ['在岗身份数', '36 = 槽位数，固定'],
    ['选身份打分', '① 已在岗者优先 ② 余量多的先用到完 ③ 周窗口将重置者优先'],
    ['换票时机', '用完才换'],
    ['储备队列', '必需'],
    ['登入频次', '每个坐席每周期一次，约 4000 次/周'],
  ],
  residentParams: [
    ['目标', '少量身份撑住吞吐'],
    ['在岗身份数', '等于登记的池身份数'],
    ['选身份打分', '① 剩余额度多者优先 ② 在途并发少者优先 ③ 周窗口将重置者优先'],
    ['换票时机', '几乎不换，用完进限速冷却等窗口重置'],
    ['储备队列', '不需要'],
    ['登入频次', '少，登一次用长期'],
  ],
  channel1Params: [
    ['额度窗口', '每天 200 次/席，次日清零'],
    ['单身份日上限', 'daily_cap = 120（均衡目标，可切上游硬限 200）'],
    ['耗尽处理', '停派新会话，已开始会话跑完；次日自动恢复，无冷却态'],
    ['活跃集合', '≥ 需求 ÷（daily_cap × 目标使用率 r），随需求伸缩'],
    ['占用槽位', '不占，官方 HTTP 接口无本地进程'],
  ],
  unifiedParams: [
    ['储备队列', '两通道共享一个储备队列'],
    ['出票顺序', '近 7 天跨账使用率（日池次数 + 周池美元）百分位最低者优先'],
    ['打分归属', '均衡分只定「下一个新身份是谁」；通道内在岗打分不变'],
    ['缺口预测', '储备可撑天数按两账合计判断'],
  ],
  signals: [
    {
      key: 'A',
      title: '信号 A · 官方余量',
      badge: '主判据',
      items: [
        ['来源', 'agy -p /usage'],
        ['精度', '官方口径，最准'],
        ['时效', '按轮询周期，默认 60 分钟'],
        ['可用性', '取决于 E3'],
      ],
      action: '余量 ≤ 阈值 → 判用完，身份直接退出',
      cardTone: 'warn',
    },
    {
      key: 'B',
      title: '信号 B · 平台自算',
      badge: '预警',
      items: [
        ['来源', '台账累计'],
        ['精度', '估算，有偏差'],
        ['时效', '实时'],
        ['可用性', '始终可用'],
      ],
      action: '累计 ≥ 周上限 × 预警比 → 停派新会话，在途回合跑完，等 A 或 C 确认',
      cardTone: 'ok',
    },
    {
      key: 'C',
      title: '信号 C · 配额类 429',
      badge: '兜底',
      items: [
        ['来源', '上游响应'],
        ['精度', '确定'],
        ['时效', '滞后，事发才知道'],
        ['可用性', '始终可用'],
      ],
      action: '收到一次 → 判用完，身份直接退出',
      cardTone: 'bad',
    },
  ],
  rate429Rows: [
    {
      type: '配额类',
      identify: 'RESOURCE_EXHAUSTED / QuotaFailure',
      handling: '一次即判用完，身份退出进冷却中',
      relation: '走信号 C',
    },
    {
      type: '限速类',
      identify: 'RATE_LIMIT_EXCEEDED 或其他速率超限',
      handling: '10 分钟内两次进限速冷却，身份留在槽位',
      relation: '不走三叠加，走状态机的限速冷却态',
    },
  ],
  cooldownRules: [
    ['取值优先级', '① 官方 reset_time（agy -p /usage 输出）。② 兜底：退出时刻 + 7 天。'],
    ['冷却截止后', '不直接回在岗。先经一次 agy -p 预热请求验证额度确已恢复，再回储备队列。'],
    ['为什么要预热', '防止官方重置时刻与实际有偏差，导致刚登入就撞 429。'],
  ],
  e3Decisions: [
    { conclusion: '重置窗口按身份算，登入速度够', strategy: '轮换可推广', strategyTone: 'warm', signal: '各身份 CD 截止时刻分散' },
    { conclusion: '重置窗口按项目算', strategy: '转常驻', strategyTone: 'cool', signal: '当前观察到：118 个 CD 全在周二 09:14' },
    { conclusion: '登入速度不够', strategy: '轮换只用于批量任务，日常用常驻', strategyTone: 'cold', signal: '储备预测第 7 天起有缺口' },
  ],
  dispatchReasons: [
    { time: '14:02:11', session: 'sess-8f3a…', identity: 'seat-0211', score: '已在岗 +50 · 余量 32% +8 · 并发 2/2 −5', rejected: 'seat-0187：预警 B 停派 · seat-0203：用完 A' },
    { time: '14:01:47', session: 'sess-2c91…', identity: 'seat-0240', score: '已在岗 +50 · 余量 100% +20 · 并发 0/2 +5 · 周窗口将重置 +15', rejected: 'seat-0234：限速冷却 · seat-0219：并发满' },
    { time: '13:58:03', session: 'sess-77b2…', identity: 'seat-0187', score: '已在岗 +50 · 余量 8% +2 · 并发 1/2 0', rejected: 'seat-0234：限速冷却 · seat-0240：模型不可用' },
    { time: '13:57:41', session: 'sess-5d0e…', identity: 'seat-0203', score: '已在岗 +50 · 余量 100% +20 · 并发 0/2 +5', rejected: 'seat-0187：余量不足 · seat-0211：并发满' },
    { time: '13:55:29', session: 'sess-9c4a…', identity: 'seat-0203', score: '已在岗 +50 · 余量 92% +18 · 并发 1/2 +2', rejected: 'seat-0219：在岗时长不足 · seat-0240：限速冷却' },
    { time: '13:52:10', session: 'sess-b1f8…', identity: 'seat-0219', score: '已在岗 +50 · 余量 64% +12 · 并发 0/2 +5', rejected: 'seat-0187：预警 B 停派 · seat-0203：用完 A' },
    { time: '13:49:33', session: 'sess-e2c7…', identity: 'seat-0240', score: '已在岗 +50 · 余量 88% +16 · 并发 2/2 −5', rejected: 'seat-0234：限速冷却 · seat-0219：模型不可用' },
  ],
};

registerMock('policy', async () => POLICY);
