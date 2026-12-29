/**
 * 指标命名约定（跨服务契约）。
 *
 * 来源（design.md D3）：
 * - 生产设计篇 §12.2「指标与坐席台账」指标表；
 * - add-platform-foundation specs/platform-operations「可观测性」需求与实施计划任务 5.2
 *   （按 caller_id 区分 401、403、429、503 拒绝）。
 *
 * 约定：
 * - 统一前缀 `jupiter_`，其余全小写 snake_case；
 * - 计数器以 `_total` 结尾，直方图以量纲后缀结尾（`_ms`）；
 * - 接入方维度指标 MUST 携带 `caller_id` 标签（CALLER_LABEL）；
 * - 拒绝分类用 `reason` 标签（REJECTION_REASON_LABEL），取值限 401/403/429/503（REJECTION_REASONS）；
 * - 未登记的指标名无法通过 metricNameSchema 校验；新条目按需经 OpenSpec 变更评审后增补。
 *
 * 注册表只冻结 Wave 1 必需条目：准入层（foundation）与身份/容量核心（调度与容量 change 的先行组）。
 * §12.2 的均衡、连续性、告警类指标随 add-seat-pool-scheduling、add-capacity-control 增补。
 */

import { z } from 'zod';

import { GE_CREDENTIAL_STATE_VALUES } from './credential-lifecycle-event.js';
import { IDENTITY_STATE_VALUES } from './identity-state.js';

/** 统一指标前缀。 */
export const METRIC_NAME_PREFIX = 'jupiter_';

/** 指标名形态：前缀加全小写 snake_case。 */
export const METRIC_NAME_PATTERN = /^jupiter_[a-z][a-z0-9_]*$/;

/** 接入方维度标签名（caller-access spec：指标 MUST 带 caller_id）。 */
export const CALLER_LABEL = 'caller_id';

/** 拒绝原因标签名。 */
export const REJECTION_REASON_LABEL = 'reason';

/** 拒绝原因分类：caller-access spec 要求可按 caller 分别查看的四种拒绝。 */
export const REJECTION_REASONS = ['401', '403', '429', '503'] as const;
export type RejectionReason = (typeof REJECTION_REASONS)[number];

/** 拒绝原因取值校验。 */
export const rejectionReasonSchema = z.enum(REJECTION_REASONS);

/** 身份维度指标 state 标签取值：直接引用七态枚举（src/identity-state.ts）。 */
export const identityStateLabelSchema = z.enum(IDENTITY_STATE_VALUES);

/**
 * GE 凭据刷新结果 result 标签取值（add-ge-credential-refresh design.md D6/D9）：
 * 429 单列（design.md D6 退避表），其余 4xx 归 http_4xx（design.md D9 清单）。
 */
export const GE_CREDENTIAL_REFRESH_RESULT_VALUES = [
  'success',
  'invalid_grant',
  'invalid_client',
  'timeout',
  'network',
  'http_4xx',
  'http_429',
  'http_5xx',
] as const;
export type GeCredentialRefreshResult = (typeof GE_CREDENTIAL_REFRESH_RESULT_VALUES)[number];

/** 刷新结果取值校验。 */
export const credentialRefreshResultSchema = z.enum(GE_CREDENTIAL_REFRESH_RESULT_VALUES);

/** GE 凭据状态 gauge 的 state 标签取值：令牌状态机七态（src/credential-lifecycle-event.ts）。 */
export const credentialStateLabelSchema = z.enum(GE_CREDENTIAL_STATE_VALUES);

const labelNameSchema = z.string().regex(/^[a-z][a-z0-9_]*$/);

export const METRIC_TYPE_VALUES = ['counter', 'gauge', 'histogram'] as const;
export type MetricType = (typeof METRIC_TYPE_VALUES)[number];

/** 单条指标定义。source 写来源章节或任务号，可按来源复核。 */
export const metricDefinitionSchema = z.object({
  name: z.string().regex(METRIC_NAME_PATTERN, '指标名必须以 jupiter_ 开头且为全小写 snake_case'),
  type: z.enum(METRIC_TYPE_VALUES),
  labels: z.array(labelNameSchema),
  description: z.string().min(1),
  source: z.string().min(1),
});
export type MetricDefinition = z.infer<typeof metricDefinitionSchema>;

/**
 * 指标注册表。与错误码目录同纪律：非注册名不可用，条目增补走 OpenSpec 变更评审。
 */
export const METRIC_CATALOG: readonly MetricDefinition[] = [
  {
    name: 'jupiter_model_requests_total',
    type: 'counter',
    labels: [CALLER_LABEL, 'model', 'channel', 'status'],
    description: '准入通过后的模型请求计数，status 为 HTTP 状态码字符串',
    source: 'foundation 实施计划任务 5.2',
  },
  {
    name: 'jupiter_request_rejections_total',
    type: 'counter',
    labels: [CALLER_LABEL, REJECTION_REASON_LABEL],
    description: '按 caller_id 与拒绝原因（401/403/429/503）分类的拒绝计数',
    source: 'foundation 实施计划任务 5.2；platform-operations「可观测性」',
  },
  {
    name: 'jupiter_caller_concurrent_rounds',
    type: 'gauge',
    labels: [CALLER_LABEL],
    description: '接入方在途回合数（并发占用）',
    source: 'caller-access spec「并发回合限制」',
  },
  {
    name: 'jupiter_request_duration_ms',
    type: 'histogram',
    labels: [CALLER_LABEL, 'channel'],
    description: '请求端到端延迟',
    source: '生产设计篇 §12.2 性能行',
  },
  {
    name: 'jupiter_request_first_chunk_ms',
    type: 'histogram',
    labels: [CALLER_LABEL, 'channel'],
    description: '首分片延迟',
    source: '生产设计篇 §12.2 性能行',
  },
  {
    name: 'jupiter_identity_state_count',
    type: 'gauge',
    labels: ['state'],
    description: '各状态身份数，state 取七态枚举值',
    source: '生产设计篇 §12.2 身份行；§6.2 七态',
  },
  {
    name: 'jupiter_identity_rejections_total',
    type: 'counter',
    labels: ['identity_id', REJECTION_REASON_LABEL],
    description: '按身份统计的 403 与 429 次数，reason 取 403/429 子集',
    source: '生产设计篇 §12.2 稳定行',
  },
  {
    name: 'jupiter_slot_capacity',
    type: 'gauge',
    labels: ['pod'],
    description: '各 Pod 物理槽位容量',
    source: '生产设计篇 §12.2 容量行；§8.3',
  },
  {
    name: 'jupiter_active_target',
    type: 'gauge',
    labels: [],
    description: '实际激活身份数（与物理槽位分离，ADR-009）',
    source: '生产设计篇 §12.2 容量行',
  },
  {
    name: 'jupiter_queue_depth',
    type: 'gauge',
    labels: [],
    description: '调度排队深度',
    source: '生产设计篇 §12.2 容量行',
  },
  {
    name: 'jupiter_dispatch_wait_ms',
    type: 'histogram',
    labels: [],
    description: '派发等待时长',
    source: '生产设计篇 §12.2 容量行',
  },
  {
    name: 'jupiter_slot_utilization',
    type: 'gauge',
    labels: [],
    description: '槽位利用率',
    source: '生产设计篇 §12.2 容量行',
  },
  // 排空候选排除计数（complete-capacity-runtime tasks 3.1，D4.5）：DrainExclusionSelector
  // 每次 select 实际移除的排空候选数累计。无标签——身份维度基数无上界，绝不进标签。
  {
    name: 'jupiter_drain_excluded_total',
    type: 'counter',
    labels: [],
    description: 'DrainExclusionSelector 每次 select 移除的排空候选数累计',
    source: 'complete-capacity-runtime #32',
  },
  // agy 运行时指标（harden-agy-runtime tasks 2.1 登记）：agy-shell /internal/metrics 与
  // seat-agent /metrics 聚合面共同消费。回合耗时信号复用上方已登记的
  // jupiter_request_duration_ms（agy-shell 按 caller_id/channel 口径写入，聚合层不改名，
  // 以避免同一事实出现两个稳定名——apply 时记录的定名决策，见 change 台账）。
  {
    name: 'jupiter_agy_process_start_failures_total',
    type: 'counter',
    labels: ['reason'],
    description: 'agy 进程启动失败计数（reason：sha_mismatch=发布物摘要校验未通过；config_missing=收据与期望摘要均未配置）',
    source: 'harden-agy-runtime tasks 2.1（agy-runtime 归档 spec「进程启动失败」指标）',
  },
  {
    name: 'jupiter_agy_health_failures_total',
    type: 'counter',
    labels: ['identity_id'],
    description: '实例健康失败计数：agy-shell 进程意外退出或启动失败时 +1',
    source: 'harden-agy-runtime tasks 2.1（agy-runtime 归档 spec「健康失败」指标）',
  },
  {
    name: 'jupiter_agy_round_cancels_total',
    type: 'counter',
    labels: [],
    description: 'agy-shell 显式取消路由生效计数',
    source: 'harden-agy-runtime tasks 2.1（agy-runtime 归档 spec「取消」指标）',
  },
  {
    name: 'jupiter_agy_mcp_timeouts_total',
    type: 'counter',
    labels: [],
    description: 'MCP 工具调用超时计数：挂起工具回合 TTL 到期强制取消时 +1',
    source: 'harden-agy-runtime tasks 1.7/2.1（挂起工具回合独立 TTL）',
  },
  {
    name: 'jupiter_agy_usage_missing_total',
    type: 'counter',
    labels: [],
    description: '成功回合缺可解析用量计数（不填零冒充计量的缺失标记）',
    source: 'harden-agy-runtime tasks 2.1（agy-runtime 归档 spec「用量缺失」指标）',
  },
  {
    name: 'jupiter_agy_process_rss_bytes',
    type: 'gauge',
    labels: ['identity_id'],
    description: '实例进程 RSS 采集（reaper 每 tick 用 ps -o rss= 采样，KB×1024）',
    source: 'harden-agy-runtime tasks 2.1（agy-runtime 归档 spec「RSS」指标）',
  },
  {
    name: 'jupiter_agy_trajectory_files_deleted_total',
    type: 'counter',
    labels: [],
    description: '轨迹会话文件保留清理删除计数（按保留期与 mtime 清理 conversations/ 过期文件）',
    source: 'harden-agy-runtime tasks 1.8/2.1（轨迹会话文件保留清理）',
  },
  {
    name: 'jupiter_dispatch_reconcile_rounds_total',
    type: 'counter',
    labels: [],
    description: '完成的调度状态对账轮次（首轮与周期轮，成功跑完一轮 +1）',
    source: 'harden-dispatch-state-machine design.md D7',
  },
  {
    name: 'jupiter_dispatch_reconcile_actions_total',
    type: 'counter',
    labels: ['action'],
    description: '对账身份级动作数，action 白名单 dead_pod_reset/rate_limit_recovered/orphan_removed',
    source: 'harden-dispatch-state-machine design.md D7',
  },
  {
    name: 'jupiter_dispatch_lease_renewals_total',
    type: 'counter',
    labels: ['result'],
    description: '回合租约续期结果计数，result 白名单 renewed/lost/failed',
    source: 'harden-dispatch-state-machine design.md D7',
  },
  {
    name: 'jupiter_dispatch_lease_cleanup_total',
    type: 'counter',
    labels: ['trigger'],
    description: '惰性清理删除的过期租约 field 数，trigger 白名单 acquire/release',
    source: 'harden-dispatch-state-machine design.md D7',
  },
  {
    name: 'jupiter_dispatch_event_prune_total',
    type: 'counter',
    labels: [],
    description: '调度事件保留期清理删除的事件行数',
    source: 'harden-dispatch-state-machine design.md D7',
  },
  {
    name: 'jupiter_sticky_renewals_total',
    type: 'counter',
    labels: ['result'],
    description: '粘滞绑定命中续期结果计数，result 白名单 renewed/failed',
    source: 'harden-dispatch-state-machine design.md D7',
  },

  // 调度策略面指标（add-seat-pool-scheduling tasks 6.2 登记）：冷却、粘滞重绑定、
  // 熔断/恢复三类机制事件计数。均衡出票类指标不在本批登记——其机制（共享储备
  // 百分位排序）随 tasks 5.6（BLOCKED-ON-E3/E8）交付，机制落地时随消费方一起
  // 增补，避免登记无消费方的死名。
  {
    name: 'jupiter_identity_cooldown_total',
    type: 'counter',
    labels: ['identity_id', 'direction'],
    description:
      '身份冷却状态迁移计数，direction 白名单 enter/exit（enter=故障处置判入冷却，exit=冷却截止到期恢复）',
    source: 'add-seat-pool-scheduling tasks 6.2',
  },
  {
    name: 'jupiter_sticky_rebinds_total',
    type: 'counter',
    labels: ['reason'],
    description:
      '粘滞重绑定计数，reason 取重绑定原因白名单 binding_dangling/state_frozen/tos_frozen/disabled/quota_exhausted（与 sticky_rebind 审计事件 reason 同源）',
    source: 'add-seat-pool-scheduling tasks 6.2',
  },
  {
    name: 'jupiter_breaker_transitions_total',
    type: 'counter',
    labels: ['scope', 'direction'],
    description:
      '熔断与恢复迁移计数，scope 白名单 pool/channel（scope 串 channel:channel2 归一为 channel），direction 白名单 open/restore',
    source: 'add-seat-pool-scheduling tasks 6.2',
  },

  // 台账服务端指标（complete-ledger-pipeline tasks 4.4 登记，原名由 add-seat-ledger
  // task 10 与 tasks 3.6 先行产出）：seat-ledger /metrics 暴露，命名与
  // services/seat-ledger/src/metrics.ts 的 LEDGER_METRIC_NAMES 一一对应。
  {
    name: 'jupiter_ledger_write_success_total',
    type: 'counter',
    labels: [],
    description: '台账 attempts 行成功写入累计（按批行数，含 ingest 路由写入）',
    source: 'add-seat-ledger task 10；complete-ledger-pipeline tasks 4.4 登记',
  },
  {
    name: 'jupiter_ledger_write_failures_total',
    type: 'counter',
    labels: [],
    description: '台账批量写入失败次数累计（批次重试或其后丢弃）',
    source: 'add-seat-ledger task 10；complete-ledger-pipeline tasks 4.4 登记',
  },
  {
    name: 'jupiter_ledger_write_dropped_total',
    type: 'counter',
    labels: [],
    description: '台账事件丢弃累计（队列溢出或重试预算耗尽）',
    source: 'add-seat-ledger task 10；complete-ledger-pipeline tasks 4.4 登记',
  },
  {
    name: 'jupiter_ledger_hung_attempts',
    type: 'gauge',
    labels: [],
    description: '最近一次悬挂扫描发现的悬挂尝试数（快照值，非累计）',
    source: 'add-seat-ledger task 10；complete-ledger-pipeline tasks 4.4 登记',
  },
  {
    name: 'jupiter_ledger_query_duration_ms',
    type: 'histogram',
    labels: ['route'],
    description: '台账查询路由处理时长',
    source: 'add-seat-ledger task 10；complete-ledger-pipeline tasks 4.4 登记',
  },
  {
    name: 'jupiter_ledger_reconciliation_diffs_total',
    type: 'counter',
    labels: ['report_type'],
    description: '对账报告非零差额行数累计（按报告类型）',
    source: 'add-seat-ledger Task 12；complete-ledger-pipeline tasks 4.4 登记',
  },
  {
    name: 'jupiter_ledger_retention_deleted_total',
    type: 'counter',
    labels: ['table'],
    description: '保留期清理删除行数累计（按表；dry-run 只统计不进本计数）',
    source: 'complete-ledger-pipeline tasks 3.6/4.4',
  },
  // 台账 HTTP writer 指标（complete-ledger-pipeline tasks 2.6/4.4）：生产端
  // assistant-adapter 与 agy-shell 各自指标面暴露的队列/丢弃/死信/发送/关停面，
  // 数据源是 shared/ledger-client LedgerEventWriter 的 WriterCounters 与 pending。
  {
    name: 'jupiter_ledger_writer_pending',
    type: 'gauge',
    labels: [],
    description: '台账 HTTP writer 队列待发送事件数（生产端进程内快照）',
    source: 'complete-ledger-pipeline tasks 2.6/4.4（design.md D5 待发量观测）',
  },
  {
    name: 'jupiter_ledger_writer_dropped_total',
    type: 'counter',
    labels: [],
    description: '台账 HTTP writer 丢弃事件累计（队列溢出或重试预算耗尽被牺牲）',
    source: 'complete-ledger-pipeline tasks 2.6/4.4',
  },
  {
    name: 'jupiter_ledger_writer_dead_letter_total',
    type: 'counter',
    labels: [],
    description: '台账 HTTP writer 死信累计（入队前校验失败被隔离的坏记录）',
    source: 'complete-ledger-pipeline tasks 2.6/4.4',
  },
  {
    name: 'jupiter_ledger_writer_send_failures_total',
    type: 'counter',
    labels: [],
    description: '台账 HTTP writer 发送失败批次数累计（含退避重试与关停排空失败）',
    source: 'complete-ledger-pipeline tasks 2.6/4.4',
  },
  {
    name: 'jupiter_ledger_writer_close_remaining_total',
    type: 'counter',
    labels: [],
    description: '台账 HTTP writer 关停排空时限到仍剩余的事件数累计（design.md D5）',
    source: 'complete-ledger-pipeline tasks 2.6/4.4',
  },
  // 台账词表漂移信号（complete-ledger-pipeline tasks 1.1/4.4）：error_class 是
  // 自由字符串，非空值未命中分类词表时计数，提示词表需增补。
  {
    name: 'jupiter_ledger_unclassified_error_class_total',
    type: 'counter',
    labels: [],
    description: '入库终态事件 error_class 非空但未登记分类词表的计数（词表漂移信号）',
    source: 'complete-ledger-pipeline tasks 1.1/4.4',
  },
  // 多模态输入指标（add-multimodal-image-input design D7）：按图逐张计数，
  // label 值全部来自有界枚举（格式/大小桶、accept/reject、拒绝 reason），
  // 禁止 caller 自定义值、URL 或字节数。
  {
    name: 'jupiter_multimodal_images_total',
    type: 'counter',
    labels: ['channel', 'format', 'size_bucket', 'result', 'reason'],
    description:
      '多模态输入图片计数（按图逐张）：channel=channel1/channel2，format=五格式桶，size_bucket=四大小桶，result=accepted/rejected，reason=拒绝原因枚举或 none',
    source: 'add-multimodal-image-input design D7/tasks 1.5',
  },
  // PAYG 付费兜底指标（add-payg-fallback-guard design 7.2）：官方 API 兜底的
  // 尝试/耗时/预算/开关与告警信号。标签值纪律：只用 caller_id、policy_id、
  // 授权 model pattern（非客户端原始模型串）与有界枚举；绝不含密钥、项目
  // 数字 ID 或提示词。告警规则需求（PAYGSwitchEnabled 等 4 条）交付
  // add-observability-stack 合并，规则阈值与本组指标名一致。
  {
    name: 'jupiter_payg_fallback_total',
    type: 'counter',
    labels: [CALLER_LABEL, 'model', 'policy_id', 'result'],
    description:
      'PAYG 兜底尝试计数，result 白名单 success/budget_denied/kill_switch/unauthorized/provider_auth_error/provider_rate_limited/provider_error/provider_timeout/invalid_request',
    source: 'add-payg-fallback-guard design 7.2',
  },
  {
    name: 'jupiter_payg_fallback_duration_ms',
    type: 'histogram',
    labels: [CALLER_LABEL, 'model', 'result'],
    description: 'PAYG 付费上游调用耗时（毫秒），按 result 区分成败',
    source: 'add-payg-fallback-guard design 7.2',
  },
  {
    name: 'jupiter_payg_budget_usage_ratio',
    type: 'gauge',
    labels: ['policy_id', 'period'],
    description: 'PAYG 预算用量比（已用+预留 / 上限），period 取 day/month，预算告警主指标',
    source: 'add-payg-fallback-guard design 7.2',
  },
  {
    name: 'jupiter_payg_budget_tokens_used',
    type: 'gauge',
    labels: ['policy_id', 'period', 'kind'],
    description: 'PAYG 预算窗口 token 计数，period 取 day/month，kind 取 used/reserved',
    source: 'add-payg-fallback-guard design 7.2',
  },
  {
    name: 'jupiter_payg_spend_micro_usd',
    type: 'gauge',
    labels: ['policy_id', 'period'],
    description: 'PAYG 平台估算花费（微美元，静态单价表估算；非 GCP 官方账单数字）',
    source: 'add-payg-fallback-guard design 7.2',
  },
  {
    name: 'jupiter_payg_enabled',
    type: 'gauge',
    labels: [],
    description: 'PAYG 兜底全局开关状态（0=关 1=开）；开关规则需求交 add-observability-stack',
    source: 'add-payg-fallback-guard design 7.2',
  },
  {
    name: 'jupiter_payg_kill_switch',
    type: 'gauge',
    labels: [],
    description: 'PAYG kill switch 状态（0=正常 1=全停）；kill 告警规则需求交 add-observability-stack',
    source: 'add-payg-fallback-guard design 7.2',
  },
  {
    name: 'jupiter_payg_alerts_total',
    type: 'counter',
    labels: ['type'],
    description: 'PAYG 告警事件计数，type 白名单 near_limit/hard_stop/config_enabled',
    source: 'add-payg-fallback-guard design 7.2',
  },
  // GE 凭据生命周期指标（add-ge-credential-refresh design D9/tasks 1.1）：通道一
  // OAuth 刷新的到期/结果/连续失败/状态四件套。标签与值纪律：result 取
  // GE_CREDENTIAL_REFRESH_RESULT_VALUES，state 取令牌状态机七态
  // （GE_CREDENTIAL_STATE_VALUES）；指标只暴露剩余秒数与分类值，绝不含令牌、
  // client_secret 或邮箱。告警规则需求（JupiterGeTokenRefreshFailing）交付
  // add-observability-stack（其 tasks 3.16 登记 blocked-by add-ge-credential-refresh），
  // 阈值建议见该 change tasks 4.3。
  {
    name: 'jupiter_ge_token_expires_in_seconds',
    type: 'gauge',
    labels: [],
    description:
      '通道一 GE access token 剩余有效期（秒）；未配置凭据时为 0。v1 单身份不设 identity 维度',
    source: 'add-ge-credential-refresh design D9/tasks 1.1',
  },
  {
    name: 'jupiter_ge_credential_refresh_total',
    type: 'counter',
    labels: ['result'],
    description:
      'GE OAuth 刷新请求计数，result 白名单 success/invalid_grant/invalid_client/timeout/network/http_4xx/http_429/http_5xx',
    source: 'add-ge-credential-refresh design D9/tasks 1.1',
  },
  {
    name: 'jupiter_ge_credential_refresh_consecutive_failures',
    type: 'gauge',
    labels: [],
    description: 'GE OAuth 刷新连续失败次数，成功刷新归零；连续失败告警主指标',
    source: 'add-ge-credential-refresh design D9/tasks 1.1',
  },
  {
    name: 'jupiter_ge_credential_state',
    type: 'gauge',
    labels: ['state'],
    description:
      'GE 凭据状态机当前状态（1=命中 0=未命中，七态互斥），state 白名单 unconfigured/cold/active/refreshing/refresh_failing/invalid_grant/revoked_local',
    source: 'add-ge-credential-refresh design D9/tasks 1.1',
  },
];

const registeredMetricNames: ReadonlySet<string> = new Set(METRIC_CATALOG.map((m) => m.name));

/** 指标名校验：未登记名不通过（spec「未登记的指标名 MUST 无法通过约定校验」）。 */
export const metricNameSchema = z.string().refine(
  (name) => registeredMetricNames.has(name),
  { message: `指标名未登记，登记表：${[...registeredMetricNames].join(', ')}` },
);

/** 按名查指标定义；未登记返回 undefined。 */
export function findMetricDefinition(name: string): MetricDefinition | undefined {
  return METRIC_CATALOG.find((m) => m.name === name);
}

/** 注册表自检：指标名唯一，且拒绝分类指标必须带 caller_id 与 reason 标签。导入即校验。 */
function assertCatalogInvariants(catalog: readonly MetricDefinition[]): void {
  const seen = new Set<string>();
  for (const metric of catalog) {
    if (seen.has(metric.name)) {
      throw new Error(`指标注册表存在重复 name：${metric.name}`);
    }
    seen.add(metric.name);
  }
  const rejections = catalog.find((m) => m.name === 'jupiter_request_rejections_total');
  if (rejections !== undefined) {
    for (const label of [CALLER_LABEL, REJECTION_REASON_LABEL]) {
      if (!rejections.labels.includes(label)) {
        throw new Error(`jupiter_request_rejections_total 缺少 ${label} 标签，无法按接入方与 401/403/429/503 分类`);
      }
    }
  }
}
assertCatalogInvariants(METRIC_CATALOG);
