import type { AlertsData } from '../../api/index.js';
import { registerMock } from '../../api/index.js';

/** 告警与熔断页 fixtures：熔断状态、403 四分类、告警规则、事件流、可观测指标。 */
export const ALERTS: AlertsData = {
  breaker: {
    active: true,
    channel: '通道二整池',
    reason: 'tos_violation',
    identity: 'seat-0031',
    time: '昨日 22:31（演练注入）',
  },
  f403: [
    { type: '条款类', identify: 'TOS_VIOLATION / appeal / banned / suspended', handling: '身份永久标记，整池熔断，所有路由 503', recovery: '人工确认后恢复通道，身份不恢复', weekly: '1（演练）' },
    { type: '认证类', identify: '登录态失效、许可、OAuth 错误码', handling: '30 秒宽限后异步复探。两次确认才隔离', recovery: '复探通过即恢复，否则转冷却中重新登入', weekly: '3' },
    { type: '模型白名单拒绝', identify: '请求的模型不在该身份可用范围', handling: '忽略，不算健康问题', recovery: '该模型对此身份禁用', weekly: '17' },
    { type: '人机验证', identify: '响应要求完成验证挑战', handling: '身份隔离 10 分钟。24 小时内两个身份触发即整池熔断', recovery: '隔离期满复探', weekly: '0' },
  ],
  rules: [
    { name: '条款类 403', condition: '任一身份出现一次', level: 'crit', action: '整池熔断，呼叫值班', mode: '强制', modeTone: 'frozen' },
    { name: '接入方鉴权失败', condition: '同一 caller 5 分钟内 401 或 403 超阈值', level: 'high', action: '检查轮换遗漏或授权变更，必要时只停用该 caller', mode: '强制', modeTone: 'frozen' },
    { name: '人机验证连发', condition: '24 小时内两个身份触发', level: 'crit', action: '整池熔断', mode: '强制', modeTone: 'frozen' },
    { name: '储备不足', condition: '储备可撑天数 < 3 天', level: 'high', action: '告警，提示加快登记或切常驻', mode: '强制', modeTone: 'frozen' },
    { name: 'CD 来源为兜底', condition: '当日退出身份中兜底占比 > 20%', level: 'warn', action: '提示 agy -p /usage 可能不可用', mode: '强制', modeTone: 'frozen' },
    { name: '限速类 429 频率', condition: '单身份 10 分钟内两次', level: 'high', action: '该身份进限速冷却', mode: '强制', modeTone: 'frozen' },
    { name: '槽位空转', condition: '有空槽但无可登入储备，持续 10 分钟', level: 'high', action: '告警，登入速度或储备不够', mode: '影子运行', modeTone: 'cool' },
    { name: '用完判据过敏', condition: '身份消耗 < 50% 上限即退出，日超 5 个', level: 'warn', action: '人工核对判据阈值', mode: '影子运行', modeTone: 'cool' },
    { name: 'quotatype 出现按量', condition: '任一请求的 quotatype 为 PAYG', level: 'crit', action: '排查身份登录模式，可能是 ADC 模式', mode: '强制', modeTone: 'frozen' },
    { name: '对账偏差', condition: '台账与官方日志差超阈值', level: 'warn', action: '人工核对', mode: '强制', modeTone: 'frozen' },
    { name: 'agy 版本变化', condition: '金丝雀版本与基线不一致', level: 'warn', action: '暂停通道二，跑回归', mode: '强制', modeTone: 'frozen' },
    { name: 'PAYG 开关', condition: '超额按量付费被打开', level: 'high', action: '关闭并排查', mode: '强制', modeTone: 'frozen' },
  ],
  events: [
    { time: '14:02', level: 'warn', text: 'seat-0234 收到限速 429 #1（窗口计数 1/2）', action: '继续观察，无动作' },
    { time: '13:55', level: 'warn', text: 'seat-0203 收到配额 429', action: '判用完 C → 进冷却中，CD 取官方 reset_time 12-29 09:14' },
    { time: '13:47', level: 'info', text: 'agy 1.6.1 金丝雀回归 48h 通过', action: '版本进镜像白名单' },
    { time: '11:20', level: 'info', text: 'seat-0067 冷却截止，预热通过', action: '回储备队列' },
    { time: '09:15', level: 'high', text: '储备可撑天数降至 6.2 天，第 7 天起有缺口', action: '告警已发；建议：加快登记 200 个坐席' },
    { time: '09:14', level: 'warn', text: 'seat-0061 冷却截止，预热中', action: '经 agy -p 发预热请求' },
    { time: '昨日 22:31', level: 'crit', text: '【演练】seat-0031 注入 TOS_VIOLATION', action: '整池熔断 → 值班确认 → 解除；全流程 42 秒' },
  ],
  observability: [
    { value: '99.7%', sub: '月度可用性（目标 ≥ 99.5%）' },
    { value: '1.9s', sub: '首分片延迟 p95（目标 < 3s）' },
    { value: '42s', sub: '403 到熔断生效（目标 < 1 分钟）' },
    { value: '2.1min', sub: '告警触达（目标 < 3 分钟）' },
  ],
};

registerMock('alerts', async () => ALERTS);
