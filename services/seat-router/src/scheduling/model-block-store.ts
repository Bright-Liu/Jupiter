import { type QueryRunner } from '../db/client.js';

/**
 * 模型封锁存储（scheduling_model_blocks，tasks.md 2.2 候选过滤的持久依据 + 3.2 的写入侧）。
 *
 * 两个消费方：
 * - 读侧 CandidateSelector（T4 注入接口 SchedulingModelBlockProbe 的 PG 实现）：
 *   hasActiveBlock(identityId, model, nowMs)——until > nowMs 即活跃封锁（严格大于，
 *   等于 now 视为到期放行，与选择器冷却边界口径一致）；无行同样视为无封锁。
 * - 写侧 FaultHandler.handle403（model_deny_403 处置）：upsertBlock 置 until。
 *
 * 表无外键（迁移注释：封锁行在身份行之后继续存在）；until 允许 null（表结构如此），
 * 但写侧语义为「封锁到某时刻」，upsertBlock 拒绝 null/非有限值，避免写出永不过期的
 * 脏行——到期放行靠 until 与 now 比较，null 行在读侧会被当无封锁跳过，写侧不制造。
 *
 * 连接纪律：QueryRunner 由调用方注入，本模块不建连接、不关闭连接。
 */
export class ModelBlockStore {
  constructor(private readonly runner: QueryRunner) {}

  /** 该身份对该模型的封锁是否未到期（until > nowMs）；无行或已到期返回 false。 */
  async hasActiveBlock(identityId: string, model: string, nowMs: number): Promise<boolean> {
    const result = await this.runner.query<{ until: Date | null }>(
      `SELECT "until" FROM seat_control.scheduling_model_blocks
       WHERE identity_id = $1 AND model = $2`,
      [identityId, model]
    );
    const until = result.rows[0]?.until;
    return until !== null && until !== undefined && until.getTime() > nowMs;
  }

  /** upsert 封锁行：同 (identity_id, model) 至多一行，until 整体覆盖为给定时刻。 */
  async upsertBlock(identityId: string, model: string, until: Date): Promise<void> {
    if (!Number.isFinite(until.getTime())) {
      throw new Error(`model block rejected: until is not a finite time (identity ${identityId}, model ${model})`);
    }
    await this.runner.query(
      `INSERT INTO seat_control.scheduling_model_blocks (identity_id, model, "until")
       VALUES ($1, $2, $3)
       ON CONFLICT (identity_id, model) DO UPDATE SET "until" = $3`,
      [identityId, model, until]
    );
  }
}
