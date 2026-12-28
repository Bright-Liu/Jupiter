import { type QueryRunner } from '../db/client.js';

/**
 * payg_settings（PAYG 兜底全局运行时配置，单行 config_key='global'）的数据访问。
 *
 * 设计依据：openspec/changes/add-payg-fallback-guard/design.md §4.3/§4.4。
 * - 读路径绝不插行：get 对行缺失返回 null，授权判定层按 disabled 处理
 *   （默认零付费流量红线：DB 无配置 = 不允许兜底）。
 * - 并发控制用 version 条件更新（乐观锁）：写操作携带读取时的 version，
 *   条件不满足（行缺失或已被并发写推进）受影响行数为 0。
 * - 全部 SQL 参数化，SET 段只从列名白名单生成。
 */

/** payg_settings 的完整读取形态（字段名 camelCase 化）。 */
export interface PaygSettingsRecord {
  /** PAYG 兜底全局开关；行缺失时判定层按 false 处理。 */
  enabled: boolean;
  /** 紧急全停标志（PG 侧；Redis 即时键 payg:kill 由编排器每请求强读，双轨）。 */
  killSwitch: boolean;
  /** 一期仅登记、不参与授权判定（design §4.3：判定链只认 caller 的 fallback_policy_id）。 */
  activePolicyId: string | null;
  /** 乐观锁版本号，条件更新成功即自增 1。 */
  version: number;
  updatedBy: string | null;
  updatedAt: Date;
}

/** 部分更新载荷；未提供的列保持原值。activePolicyId 显式传 null 即清空登记。 */
export interface PaygSettingsPatch {
  enabled?: boolean;
  killSwitch?: boolean;
  activePolicyId?: string | null;
}

/** update 白名单：camelCase patch 字段 → 数据库列名。SQL 的 SET 段只从这里生成。 */
const SETTINGS_PATCH_COLUMNS = {
  enabled: 'enabled',
  killSwitch: 'kill_switch',
  activePolicyId: 'active_policy_id',
} as const;

/** 校验 patch 并产出 (列名, 参数值) 列表（照 callerPatchAssignments 模式）。 */
function settingsPatchAssignments(patch: PaygSettingsPatch): Array<readonly [column: string, value: unknown]> {
  const assignments: Array<readonly [column: string, value: unknown]> = [];
  for (const [key, value] of Object.entries(patch)) {
    // 必须用自有属性判断：普通索引访问会让 '__proto__' 命中 Object.prototype 上的访问器。
    if (!Object.hasOwn(SETTINGS_PATCH_COLUMNS, key)) {
      throw new Error(`payg settings update rejected: field '${key}' is not whitelisted`);
    }
    const column: string = SETTINGS_PATCH_COLUMNS[key as keyof typeof SETTINGS_PATCH_COLUMNS];
    assignments.push([column, value]);
  }
  if (assignments.length === 0) {
    throw new Error('payg settings update rejected: patch must contain at least one whitelisted field');
  }
  return assignments;
}

const SETTINGS_COLUMNS = 'enabled, kill_switch, active_policy_id, version, updated_by, updated_at';

interface SettingsRow {
  enabled: boolean;
  kill_switch: boolean;
  active_policy_id: string | null;
  /** bigint 列，pg 以字符串返回。 */
  version: string;
  updated_by: string | null;
  updated_at: Date;
}

function toSettings(row: SettingsRow): PaygSettingsRecord {
  return {
    enabled: row.enabled,
    killSwitch: row.kill_switch,
    activePolicyId: row.active_policy_id,
    version: Number(row.version),
    updatedBy: row.updated_by,
    updatedAt: row.updated_at,
  };
}

/**
 * payg_settings 的数据访问。构造收 QueryRunner：传连接池则各方法独立执行，
 * 传事务客户端则与调用方（管理路由的审计写入）同事务。
 */
export class PaygSettingsRepository {
  constructor(private readonly runner: QueryRunner) {}

  /** 读单行；从未配置过（表为空）返回 null，判定层按 disabled 处理。绝不自动插行。 */
  async get(): Promise<PaygSettingsRecord | null> {
    const result = await this.runner.query<SettingsRow>(
      `SELECT ${SETTINGS_COLUMNS} FROM payg_settings WHERE config_key = 'global'`
    );
    const row = result.rows[0];
    return row ? toSettings(row) : null;
  }

  /**
   * 带 version 条件的部分更新：UPDATE ... WHERE config_key='global' AND version=$n，
   * 成功路径在同一语句内自增 version 并刷新 updated_by/updated_at。
   *
   * 受影响行数=0（行尚未配置，或 version 已被并发写推进）时返回 null——实施定案为
   * 「返回 null 而不抛错」：并发冲突是本仓库的预期业务态而非异常，调用方（管理路由）
   * 据此映射 409，仓库层不掺入 HTTP/错误码语义。行缺失与版本过期对调用方同属
   * 「手里的快照不可写」，共用 null 返回。
   */
  async update(
    patch: PaygSettingsPatch,
    expectedVersion: number,
    updatedBy: string
  ): Promise<PaygSettingsRecord | null> {
    const assignments = settingsPatchAssignments(patch);
    const setClause = assignments.map(([column], index) => `${column} = $${index + 1}`).join(', ');
    const values: unknown[] = [...assignments.map(([, value]) => value), updatedBy, expectedVersion];
    const result = await this.runner.query<SettingsRow>(
      `UPDATE payg_settings SET ${setClause},
                             version = version + 1,
                             updated_by = $${assignments.length + 1},
                             updated_at = now()
       WHERE config_key = 'global' AND version = $${assignments.length + 2}
       RETURNING ${SETTINGS_COLUMNS}`,
      values
    );
    const row = result.rows[0];
    return row ? toSettings(row) : null;
  }

  /**
   * 首次配置落行：全仓库唯一的显式 INSERT 入口（读路径与 update 绝不插行）。
   * 供管理路由在 get() 返回 null 时执行「写入即初始配置」；行已存在时 pg 23505
   * 上抛，调用方应改走 update（并发首配置由此自然收敛为一人成功）。
   * 未提供的字段落库层默认值（enabled=false、kill_switch=false、active_policy_id=NULL）。
   */
  async create(initial: PaygSettingsPatch, updatedBy: string): Promise<PaygSettingsRecord> {
    const assignments = settingsPatchAssignments(initial);
    const insertColumns = ['config_key', ...assignments.map(([column]) => column), 'updated_by'];
    const values: unknown[] = ['global', ...assignments.map(([, value]) => value), updatedBy];
    const placeholders = insertColumns.map((_, index) => `$${index + 1}`);
    const result = await this.runner.query<SettingsRow>(
      `INSERT INTO payg_settings (${insertColumns.join(', ')})
       VALUES (${placeholders.join(', ')})
       RETURNING ${SETTINGS_COLUMNS}`,
      values
    );
    const row = result.rows[0];
    if (!row) throw new Error('payg_settings insert returned no row');
    return toSettings(row);
  }
}
