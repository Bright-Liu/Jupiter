import { type QueryRunner } from '../db/client.js';

/** capacity_config.mode 的取值集合，由库层 CHECK 约束保证，读取时收窄即可。 */
export type CapacityMode = 'off' | 'manual' | 'auto';

/** capacity_config 表的完整读取形态（字段名 camelCase 化）。 */
export interface CapacityConfigRecord {
  mode: CapacityMode;
  activeTarget: number;
  maxTotalSlots: number;
  maxActiveIdentities: number;
  maxNewLoginsPerHour: number;
  /** 0-100，占 active_target 百分比/小时。 */
  maxIdentityTurnoverPercent: number;
  scaleUpStepMax: number;
  scaleDownStepMax: number;
  scaleUpCooldownMs: number;
  scaleDownCooldownMs: number;
  evaluationIntervalMs: number;
  /** jsonb 可空，E8 校准前 null。 */
  dailyPool: { demand: number; dailyCap: number; targetRatio: number } | null;
  version: number;
  updatedBy: string;
  updatedAt: Date;
}

export type CapacityConfigPatch = Partial<
  Omit<CapacityConfigRecord, 'version' | 'updatedBy' | 'updatedAt' | 'dailyPool'>
> & { dailyPool?: CapacityConfigRecord['dailyPool'] };

/** put 白名单：camelCase patch 字段 → 数据库列名。SQL 的 SET 段只从这里生成。 */
const CONFIG_PATCH_COLUMNS = {
  mode: 'mode',
  activeTarget: 'active_target',
  maxTotalSlots: 'max_total_slots',
  maxActiveIdentities: 'max_active_identities',
  maxNewLoginsPerHour: 'max_new_logins_per_hour',
  maxIdentityTurnoverPercent: 'max_identity_turnover_percent',
  scaleUpStepMax: 'scale_up_step_max',
  scaleDownStepMax: 'scale_down_step_max',
  scaleUpCooldownMs: 'scale_up_cooldown_ms',
  scaleDownCooldownMs: 'scale_down_cooldown_ms',
  evaluationIntervalMs: 'evaluation_interval_ms',
  dailyPool: 'daily_pool',
} as const;

/**
 * 校验 put patch 并产出 (列名, 参数值) 列表。
 * 非白名单字段（含自有 __proto__ 等键）与空 patch 都抛错；列名全部来自固定映射，
 * 值交给 $n 参数占位，绝不拼接进 SQL 文本。
 */
function capacityConfigPatchAssignments(
  patch: CapacityConfigPatch
): Array<readonly [column: string, value: unknown]> {
  const assignments: Array<readonly [column: string, value: unknown]> = [];
  for (const [key, value] of Object.entries(patch)) {
    // 必须用自有属性判断：普通索引访问会让 '__proto__' 命中 Object.prototype 上的访问器，
    // 把原型链上的键误判成白名单字段。
    if (!Object.hasOwn(CONFIG_PATCH_COLUMNS, key)) {
      throw new Error(`capacity config put rejected: field '${key}' is not whitelisted`);
    }
    const column: string = CONFIG_PATCH_COLUMNS[key as keyof typeof CONFIG_PATCH_COLUMNS];
    // SQL NULL ≠ jsonb null（防回归）：daily_pool 是 NOT NULL 的 jsonb，业务语义上的
    // 「未设置」（E8 校准前）指 jsonb null 字面量，即列默认 'null'::jsonb。JS null 直接
    // 绑定参数时 pg 发送的是 SQL NULL，插入与冲突更新两条路径都会撞 23502 not-null
    // violation。这里把 null/undefined 转成字符串 'null'，库层按上下文推断的 jsonb
    // 参数类型把它解析回 JSON null；非空对象值由 pg 自动 JSON.stringify，无需处理。
    if (column === 'daily_pool' && (value === null || value === undefined)) {
      assignments.push([column, 'null'] as const);
      continue;
    }
    assignments.push([column, value] as const);
  }
  if (assignments.length === 0) {
    throw new Error('capacity config put rejected: patch must contain at least one whitelisted field');
  }
  return assignments;
}

const CONFIG_COLUMNS =
  'config_key, mode, active_target, max_total_slots, max_active_identities, ' +
  'max_new_logins_per_hour, max_identity_turnover_percent, scale_up_step_max, ' +
  'scale_down_step_max, scale_up_cooldown_ms, scale_down_cooldown_ms, ' +
  'evaluation_interval_ms, daily_pool, version, updated_by, updated_at';

interface ConfigRow {
  config_key: string;
  mode: string;
  active_target: number;
  max_total_slots: number;
  max_active_identities: number;
  max_new_logins_per_hour: number;
  max_identity_turnover_percent: number;
  scale_up_step_max: number;
  scale_down_step_max: number;
  scale_up_cooldown_ms: string;
  scale_down_cooldown_ms: string;
  evaluation_interval_ms: string;
  daily_pool: CapacityConfigRecord['dailyPool'];
  version: number;
  updated_by: string;
  updated_at: Date;
}

/** mode 取值由表上的 CHECK 约束保证，读取时收窄即可；pg 把 int8 以字符串返回，转 number 安全。 */
function toConfig(row: ConfigRow): CapacityConfigRecord {
  return {
    mode: row.mode as CapacityMode,
    activeTarget: row.active_target,
    maxTotalSlots: row.max_total_slots,
    maxActiveIdentities: row.max_active_identities,
    maxNewLoginsPerHour: row.max_new_logins_per_hour,
    maxIdentityTurnoverPercent: row.max_identity_turnover_percent,
    scaleUpStepMax: row.scale_up_step_max,
    scaleDownStepMax: row.scale_down_step_max,
    scaleUpCooldownMs: Number(row.scale_up_cooldown_ms),
    scaleDownCooldownMs: Number(row.scale_down_cooldown_ms),
    evaluationIntervalMs: Number(row.evaluation_interval_ms),
    dailyPool: row.daily_pool,
    version: row.version,
    updatedBy: row.updated_by,
    updatedAt: row.updated_at,
  };
}

/**
 * capacity_config（单行全局容量配置，config_key 固定 'global'）的数据访问。
 * put 用单条 INSERT ... ON CONFLICT 原子 upsert（镜像 PolicyRepository）：首次插入走
 * 库层各列默认值与 version 默认值 1，冲突时未提供 patch 的列保持原值、version 由数据库
 * 在原行上自增，不做应用层读-改-写，无并发丢失更新窗口。
 * dailyPool 传 null（或 undefined）写入的是 jsonb null 字面量（「未设置」语义），
 * 不是 SQL NULL：daily_pool 列 NOT NULL，直接绑定 JS null 会撞 23502（见白名单映射处注释）。
 * 不提供 delete：全局配置行始终存在（put 过之后），回退语义归应用层。
 */
export class CapacityConfigRepository {
  constructor(private readonly runner: QueryRunner) {}

  /** 读取 global 配置；从未写入过（表为空）时返回 null。 */
  async get(): Promise<CapacityConfigRecord | null> {
    const result = await this.runner.query<ConfigRow>(
      `SELECT ${CONFIG_COLUMNS}
       FROM capacity_config
       WHERE config_key = 'global'`
    );
    const row = result.rows[0];
    return row ? toConfig(row) : null;
  }

  /**
   * 读取 global 配置并对该行加写锁（FOR UPDATE）：配置 PATCH 事务的首读专用，使
   * 「读 before → 上限校验 → upsert → 审计 → 事件」整段临界区按行锁串行，两个并发
   * PATCH 不可能同时基于同一旧版本通过越限校验（complete-capacity-runtime #30）。
   * 只接受事务客户端（PoolClient）；锁到事务 COMMIT/ROLLBACK 为止。表为空时锁不到行
   * （空集无锁对象），并发首写由 put 的 ON CONFLICT 唯一冲突串行（design D2）。
   */
  async getForUpdate(): Promise<CapacityConfigRecord | null> {
    const result = await this.runner.query<ConfigRow>(
      `SELECT ${CONFIG_COLUMNS}
       FROM capacity_config
       WHERE config_key = 'global'
       FOR UPDATE`
    );
    const row = result.rows[0];
    return row ? toConfig(row) : null;
  }

  /**
   * 原子 upsert global 配置行：patch 字段白名单映射成 SET 列，未提供的列在冲突时保持
   * 原值（首次插入走库层默认）；每次写入 version 自增 1、updated_by / updated_at 刷新。
   */
  async put(patch: CapacityConfigPatch, updatedBy: string): Promise<CapacityConfigRecord> {
    const assignments = capacityConfigPatchAssignments(patch);
    const insertColumns = ['config_key', ...assignments.map(([column]) => column), 'updated_by'];
    const values = [
      'global',
      ...assignments.map(([, value]) => value),
      updatedBy,
    ];
    const placeholders = insertColumns.map((_, index) => `$${index + 1}`);
    // 冲突分支的 SET 段同样只从白名单列名生成；version = 表名引用原行值，由库层自增。
    const setClause = assignments
      .map(([column], index) => `${column} = $${index + 2}`)
      .join(', ');
    const result = await this.runner.query<ConfigRow>(
      `INSERT INTO capacity_config (${insertColumns.join(', ')})
       VALUES (${placeholders.join(', ')})
       ON CONFLICT (config_key)
       DO UPDATE SET ${setClause},
                     version = capacity_config.version + 1,
                     updated_by = $${values.length},
                     updated_at = now()
       RETURNING ${CONFIG_COLUMNS}`,
      values
    );
    const row = result.rows[0];
    if (!row) throw new Error('capacity_config upsert returned no row');
    return toConfig(row);
  }
}
