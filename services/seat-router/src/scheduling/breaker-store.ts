import { type QueryRunner } from '../db/client.js';
import { SchedulingEventRepository } from './scheduling-event-repository.js';
import type { BreakerTransitionMetrics } from './scheduling-metrics.js';

/**
 * 熔断侧持久化（tasks.md 3.2 整池/通道熔断 + 认证双重确认/人机验证隔离的计数来源）。
 *
 * 本文件承载两张「熔断侧」PG 表的数据访问（与迁移 20261224000001 的分组一致）：
 * - SchedulingBreakerStore：scheduling_breakers（scope 一行的熔断器状态），
 *   freeze/restore 均写 scheduling_events 审计事件。
 * - IdentityFaultRepository：scheduling_identity_faults（同身份同类故障累计一行，
 *   confirm_count 递增），供 FaultHandler.handle403 的认证 30s 宽限双重确认与
 *   人机验证 24h 多身份整池熔断查询。
 *
 * 事件 kind 词汇表（brief 钉死，T9 指标白名单断言与之一致）：
 * - freeze('pool') → `pool_breaked`；freeze('channel:…') → `channel_frozen`；
 *   restore(scope) → `channel_restored`（恢复只有一个 kind；pool 恢复靠 details.scope 区分）。
 * - 三种事件必含 actor、correlationId、before_state、after_state（审计红线）；
 *   before/after 取熔断器自身的 'active'/'inactive' 文本，不与身份七态混用。
 * - 事件与审计字段只放引用与状态名，绝不放凭据正文/token（平台凭据红线）。
 *
 * 装配适配（T4 注入形状裁定）：正本方法名为 isActive（brief 签名），isBreaked 是
 * 同语义别名——CandidateSelector 的 SchedulingBreakerProbe 注入形状钉为
 * `isBreaked(scope)`（T4 已用），本类带该别名后可直接作为 breakers 依赖传入
 * CandidateSelector，无需适配器；选择 isBreaked 收敛名是 progress.md 裁定
 * 「若两名字必须收敛，以 isBreaked 为准（T4 已用）」的落实。
 *
 * 一致性口径：先写 breaker 行、后写事件（与 T2 sticky 的「先事件后写」相反）——
 * 熔断是保护性动作，两步之间进程中断时，宁可「保护已生效但缺一条事件」，
 * 不可「审计宣称已熔断而闸门实际未落」。跨两表无事务（事件表 append 复用同一
 * runner；调用方如需强一致可传事务连接）。时间戳用库层 now()（与迁移默认一致，
 * 跨副本无时钟偏移）；identity_faults 的时间由调用方显式传参（处置侧持有 nowMs）。
 *
 * 连接纪律：QueryRunner 由调用方注入，本模块不建连接、不关闭连接。
 */

/** 熔断范围键：整池与条款冻结涉及的 channel2 通道（channel1 暂无熔断来源，接口扩宽时再加）。 */
export type BreakerScope = 'pool' | 'channel:channel2';

/** freeze 的输入：引发熔断的故障分类（如 tos_403 / human_verification_403）与审计字段。 */
export interface BreakerFreezeInput {
  reasonClass: string;
  correlationId?: string;
  actor?: string;
}

/** restore 的输入：人工恢复的审计字段（actor 必填，恢复是显式人工动作）。 */
export interface BreakerRestoreInput {
  actor: string;
  sourceIp?: string;
  correlationId?: string;
}

interface BreakerRow {
  scope: string;
  active: boolean;
  reason_class: string | null;
  frozen_at: Date | null;
  restored_at: Date | null;
  restored_by: string | null;
}

/** scheduling_identity_faults 的完整读取形态（字段名 camelCase 化）。 */
export interface IdentityFaultRecord {
  identityId: string;
  faultClass: string;
  firstAt: Date;
  confirmCount: number;
  lastAt: Date;
  /** 该故障类的熔断到期时间；null = 未熔断（认证隔离走 enabled=false，无自动到期）。 */
  until: Date | null;
}

/** record 的写入形状：confirm_count / first_at / last_at / until 全由调用方给定。 */
export interface IdentityFaultRecordInput {
  identityId: string;
  faultClass: string;
  confirmCount: number;
  firstAt: Date;
  lastAt: Date;
  until?: Date | null;
}

interface FaultRow {
  identity_id: string;
  fault_class: string;
  first_at: Date;
  confirm_count: number;
  last_at: Date;
  until: Date | null;
}

function toFault(row: FaultRow): IdentityFaultRecord {
  return {
    identityId: row.identity_id,
    faultClass: row.fault_class,
    firstAt: row.first_at,
    confirmCount: row.confirm_count,
    lastAt: row.last_at,
    until: row.until,
  };
}

/**
 * scheduling_breakers 的数据访问。所有 SQL 参数化，表名显式限定 seat_control schema
 * （与迁移一致，不依赖连接 search_path）。
 */
export class SchedulingBreakerStore {
  private readonly runner: QueryRunner;
  private readonly events: SchedulingEventRepository;
  private readonly metrics?: BreakerTransitionMetrics;

  constructor(runner: QueryRunner, metrics?: BreakerTransitionMetrics) {
    this.runner = runner;
    // 事件写复用 T2 的事件仓库（同一 runner），不在此复刻 INSERT 语句。
    this.events = new SchedulingEventRepository(runner);
    // 熔断迁移埋点（tasks 6.2），可缺省；freeze/restore 成功落库后发 open/restore。
    this.metrics = metrics;
  }

  /** 熔断是否 active；无该 scope 的行视为未熔断（false）。 */
  async isActive(scope: BreakerScope): Promise<boolean> {
    const result = await this.runner.query<{ active: boolean }>(
      `SELECT active FROM seat_control.scheduling_breakers WHERE scope = $1`,
      [scope]
    );
    return result.rows[0]?.active ?? false;
  }

  /** T4 SchedulingBreakerProbe 的注入形状（同语义别名，见类头注释「装配适配」）。 */
  async isBreaked(scope: BreakerScope): Promise<boolean> {
    return this.isActive(scope);
  }

  /**
   * 熔断（幂等覆盖）：scope 行置 active=true、reason_class/frozen_at=now()，并清掉
   * restored_at/restored_by——行代表熔断器当前状态，恢复痕迹随新一轮熔断失效。
   * 恢复中的重复 freeze 双写结果相同（幂等终态）。事件 kind 按 scope 取
   * pool_breaked / channel_frozen，before 取冻结前的 active 值（无行按 inactive）。
   */
  async freeze(scope: BreakerScope, input: BreakerFreezeInput): Promise<void> {
    const existing = await this.readRow(scope);
    await this.runner.query(
      `INSERT INTO seat_control.scheduling_breakers (scope, active, reason_class, frozen_at, restored_at, restored_by)
       VALUES ($1, true, $2, now(), NULL, NULL)
       ON CONFLICT (scope) DO UPDATE
         SET active = true, reason_class = $2, frozen_at = now(), restored_at = NULL, restored_by = NULL`,
      [scope, input.reasonClass]
    );
    await this.events.append({
      kind: scope === 'pool' ? 'pool_breaked' : 'channel_frozen',
      reason: input.reasonClass,
      correlationId: input.correlationId,
      actor: input.actor,
      beforeState: existing?.active ? 'active' : 'inactive',
      afterState: 'active',
      details: { scope, reasonClass: input.reasonClass },
    });
    // 熔断判入（tasks 6.2）：行与事件都落库后计 open（scope 归一在指标类内做）。
    this.metrics?.incBreakerTransition(scope, 'open');
  }

  /**
   * 恢复（人工审批位，tasks.md 4.1 的 API 消费）：active=false、restored_at=now()、
   * restored_by=actor。无行或本就 inactive 返回 false 且不写任何东西（幂等：重复恢复
   * 只生效一次）。事件 kind=channel_restored（恢复唯一 kind，见类头注释），reason 沿用
   * 熔断时的 reason_class，恢复人另见 actor 与 details.scope。
   *
   * 并发守卫（评审 P2）：UPDATE 带 `AND active = true` 条件并以 RETURNING 判定——
   * readRow 与 UPDATE 之间并发落下的 freeze（如 hv 整池熔断/通道冻结）不再被恢复
   * 无条件覆盖回 inactive；并发双 restore 也只在第一个生效分支写事件与指标。
   */
  async restore(scope: BreakerScope, input: BreakerRestoreInput): Promise<boolean> {
    const existing = await this.readRow(scope);
    if (!existing || !existing.active) return false;
    const updated = await this.runner.query(
      `UPDATE seat_control.scheduling_breakers
       SET active = false, restored_at = now(), restored_by = $2
       WHERE scope = $1 AND active = true
       RETURNING scope`,
      [scope, input.actor]
    );
    // 0 行=读到的 active 行已被并发 freeze 翻回 true 之外的其他方动过（或已恢复）：
    // 按幂等 no-op 返回 false，不写事件、不计数。
    if (updated.rows.length === 0) return false;
    await this.events.append({
      kind: 'channel_restored',
      reason: existing.reason_class ?? undefined,
      correlationId: input.correlationId,
      actor: input.actor,
      sourceIp: input.sourceIp,
      beforeState: 'active',
      afterState: 'inactive',
      details: { scope },
    });
    // 恢复（tasks 6.2）：幂等恢复只在真生效分支走到这里，计一次 restore。
    this.metrics?.incBreakerTransition(scope, 'restore');
    return true;
  }

  private async readRow(scope: BreakerScope): Promise<BreakerRow | null> {
    const result = await this.runner.query<BreakerRow>(
      `SELECT scope, active, reason_class, frozen_at, restored_at, restored_by
       FROM seat_control.scheduling_breakers WHERE scope = $1`,
      [scope]
    );
    return result.rows[0] ?? null;
  }
}

/**
 * scheduling_identity_faults 的数据访问。所有 SQL 参数化；不建外键（迁移注释：
 * 审计/计数行必须能在身份行之后继续存在）。
 */
export class IdentityFaultRepository {
  constructor(private readonly runner: QueryRunner) {}

  /** 读同身份同类故障的累计行；无记录返回 null。 */
  async findByIdentityAndClass(identityId: string, faultClass: string): Promise<IdentityFaultRecord | null> {
    const result = await this.runner.query<FaultRow>(
      `SELECT identity_id, fault_class, first_at, confirm_count, last_at, "until"
       FROM seat_control.scheduling_identity_faults
       WHERE identity_id = $1 AND fault_class = $2`,
      [identityId, faultClass]
    );
    const row = result.rows[0];
    return row ? toFault(row) : null;
  }

  /**
   * 累计/upsert 一行故障计数：同 (identity_id, fault_class) 至多一行，confirm_count 与
   * first_at / last_at / until 全由调用方给定（处置语义归 FaultHandler，仓库层不推导）。
   */
  async record(input: IdentityFaultRecordInput): Promise<void> {
    await this.runner.query(
      `INSERT INTO seat_control.scheduling_identity_faults
         (identity_id, fault_class, first_at, confirm_count, last_at, "until")
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (identity_id, fault_class) DO UPDATE
         SET first_at = $3, confirm_count = $4, last_at = $5, "until" = $6`,
      [input.identityId, input.faultClass, input.firstAt, input.confirmCount, input.lastAt, input.until ?? null]
    );
  }

  /**
   * 24h 整池熔断的多身份查询：统计 last_at 在 sinceMs 之后有过该类故障、且排除
   * excludeIdentityId（当前正在处置的身份）的不同身份数。排除当前身份是 brief
   * 「不同 identity 的 hv 记录 ≥1」的直接表达：≥1 即存在另一个近期触发者。
   */
  async countDistinctIdentities(faultClass: string, sinceMs: number, excludeIdentityId: string): Promise<number> {
    const result = await this.runner.query<{ count: string }>(
      `SELECT count(DISTINCT identity_id) AS count
       FROM seat_control.scheduling_identity_faults
       WHERE fault_class = $1 AND last_at > $2 AND identity_id <> $3`,
      [faultClass, new Date(sinceMs), excludeIdentityId]
    );
    return Number(result.rows[0]?.count ?? 0);
  }
}
