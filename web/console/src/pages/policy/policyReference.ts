/**
 * 调度策略页的固定参照内容（complete-console-operations task 2.3.3）。
 *
 * 这里全部是方法论文案：轮换/常驻参数、三叠加判据、两类 429、冷却规则、
 * E3 决策来自生产设计篇与 ADR，是设计文档不是服务端数据。mock 与 live
 * 渲染同一份常量，live 下不产生任何「参照表请求」，也不得把这些键当作
 * policy_data 的字段投影（服务端已消费键只有 classification/dispatch，
 * 见 services/seat-router/src/scheduling/identity-service.ts:92）。
 *
 * 行类型与 api/types.ts 的 PolicyData 字段同形（可变元组），mock 组合根
 * 可以直接展开复用，不必做 readonly 适配。
 */

/** KV 表行：左列为项名，右列为文案。 */
export type KvRow = [string, string];

/** 三叠加判据卡的色调（与原型 CARD_TONES 对应）。 */
export type SignalTone = 'warn' | 'ok' | 'bad';

/** E3 决策表的推广策略徽标色调。 */
export type StrategyTone = 'warm' | 'cool' | 'cold';

/** 三叠加判据卡：信号 A（官方余量）、B（平台自算）、C（配额类 429）。 */
export type SignalCard = {
  key: 'A' | 'B' | 'C';
  title: string;
  badge: string;
  items: KvRow[];
  action: string;
  cardTone: SignalTone;
};

/** 两类 429 的识别与处理。 */
export interface Rate429Row {
  type: string;
  identify: string;
  handling: string;
  relation: string;
}

/** E3 试点结论 → 推广策略。 */
export interface E3Decision {
  conclusion: string;
  strategy: string;
  strategyTone: StrategyTone;
  signal: string;
}

/** 轮换策略 · 填充优先（生产设计篇 §6.3 · ADR-008）。 */
export const ROTATION_PARAMS: KvRow[] = [
  ['目标', '全部坐席的额度用满'],
  ['在岗身份数', '36 = 槽位数，固定'],
  ['选身份打分', '① 已在岗者优先 ② 余量多的先用到完 ③ 周窗口将重置者优先'],
  ['换票时机', '用完才换'],
  ['储备队列', '必需'],
  ['登入频次', '每个坐席每周期一次，约 4000 次/周'],
];

/** 常驻策略 · 均衡（未启用）。 */
export const RESIDENT_PARAMS: KvRow[] = [
  ['目标', '少量身份撑住吞吐'],
  ['在岗身份数', '等于登记的池身份数'],
  ['选身份打分', '① 剩余额度多者优先 ② 在途并发少者优先 ③ 周窗口将重置者优先'],
  ['换票时机', '几乎不换，用完进限速冷却等窗口重置'],
  ['储备队列', '不需要'],
  ['登入频次', '少，登一次用长期'],
];

/** 通道一 · 日池轮换（ADR-010）。 */
export const CHANNEL1_PARAMS: KvRow[] = [
  ['额度窗口', '每天 200 次/席，次日清零'],
  ['单身份日上限', 'daily_cap = 120（均衡目标，可切上游硬限 200）'],
  ['耗尽处理', '停派新会话，已开始会话跑完；次日自动恢复，无冷却态'],
  ['活跃集合', '≥ 需求 ÷（daily_cap × 目标使用率 r），随需求伸缩'],
  ['占用槽位', '不占，官方 HTTP 接口无本地进程'],
];

/** 两通道统一规划 · 共享储备与均衡出票。 */
export const UNIFIED_PARAMS: KvRow[] = [
  ['储备队列', '两通道共享一个储备队列'],
  ['出票顺序', '近 7 天跨账使用率（日池次数 + 周池美元）百分位最低者优先'],
  ['打分归属', '均衡分只定「下一个新身份是谁」；通道内在岗打分不变'],
  ['缺口预测', '储备可撑天数按两账合计判断'],
];

/** 三叠加判据：A 主判据、B 预警、C 兜底。 */
export const SIGNALS: SignalCard[] = [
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
];

/** 两类 429 要分开：配额类走信号 C，限速类走状态机限速冷却态。 */
export const RATE429_ROWS: Rate429Row[] = [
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
];

/** 冷却截止时间取值与预热规则。 */
export const COOLDOWN_RULES: KvRow[] = [
  ['取值优先级', '① 官方 reset_time（agy -p /usage 输出）。② 兜底：退出时刻 + 7 天。'],
  ['冷却截止后', '不直接回在岗。先经一次 agy -p 预热请求验证额度确已恢复，再回储备队列。'],
  ['为什么要预热', '防止官方重置时刻与实际有偏差，导致刚登入就撞 429。'],
];

/** E3 试点结论决定推广策略。 */
export const E3_DECISIONS: E3Decision[] = [
  { conclusion: '重置窗口按身份算，登入速度够', strategy: '轮换可推广', strategyTone: 'warm', signal: '各身份 CD 截止时刻分散' },
  { conclusion: '重置窗口按项目算', strategy: '转常驻', strategyTone: 'cool', signal: '当前观察到：118 个 CD 全在周二 09:14' },
  { conclusion: '登入速度不够', strategy: '轮换只用于批量任务，日常用常驻', strategyTone: 'cold', signal: '储备预测第 7 天起有缺口' },
];
