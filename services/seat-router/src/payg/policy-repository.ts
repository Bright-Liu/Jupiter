import { type QueryRunner } from '../db/client.js';
import { FALLBACK_POLICY_ID_PATTERN } from '../callers/validation.js';

/**
 * payg_fallback_policies（PAYG 兜底授权与预算分组）的数据访问。
 *
 * 设计依据：openspec/changes/add-payg-fallback-guard/design.md §4.3/§4.4。
 * - 不提供物理删除：停用一律走 update 的 enabled=false，保留审计关联（与 caller 同口径）。
 * - 全部 SQL 参数化；update 的 SET 段只从列名白名单生成，值交给 $n 占位。
 * - 语义校验（family/trigger 枚举、预算上限非空等）属管理服务层与库层 CHECK；
 *   本仓库只守进程内必须成立的形态不变量（policy_id 正则，DB CHECK 兜底）。
 */

/** payg_fallback_policies.provider 的取值集合，由库层 CHECK 保证，读取时收窄即可。 */
export type PaygProvider = 'gemini-dev' | 'vertex';

/** payg_fallback_policies 的完整读取形态（字段名 camelCase 化）。 */
export interface PaygPolicyRecord {
  policyId: string;
  displayName: string;
  enabled: boolean;
  provider: PaygProvider;
  /** 可兜底的内部模型 pattern 集合；空数组=拒绝全部（fail closed）。 */
  allowedModels: string[];
  /** 允许触发兜底的失败类别；upstream_403 默认排除（条款类熔断不兜底）。 */
  triggerClasses: string[];
  /** 日 token 上限；0 语义=拒绝全部，不用 0 表示无限。 */
  dayTokenLimit: number;
  /** 月 token 上限；库层 NULL=无限，一期管理 API 拒绝 NULL 强制填预算。 */
  monthTokenLimit: number | null;
  /** 日请求数上限；NULL 同上。 */
  dayRequestLimit: number | null;
  /** 告警阈值百分比（1-100），用量比首次达到即产生去重告警事件。 */
  alertThresholdPct: number;
  /** 内部模型 pattern → Google 官方模型名的显式映射（jsonb），未映射模型拒绝兜底。 */
  modelMap: Record<string, string>;
  createdAt: Date;
  updatedAt: Date;
}

/** create 的输入形态：预算与告警字段必填，强制显式配置（design §4.3「强制填预算」）。 */
export interface PaygPolicyCreateInput {
  policyId: string;
  displayName: string;
  enabled: boolean;
  provider: PaygProvider;
  allowedModels: string[];
  triggerClasses: string[];
  dayTokenLimit: number;
  monthTokenLimit: number | null;
  dayRequestLimit: number | null;
  alertThresholdPct: number;
  modelMap: Record<string, string>;
}

/** update 允许修改的字段；policy_id 不可改（主键即审计锚点）。 */
export type PaygPolicyPatch = Partial<Omit<PaygPolicyRecord, 'policyId' | 'createdAt' | 'updatedAt'>>;

/** update 白名单：camelCase patch 字段 → 数据库列名。SQL 的 SET 段只从这里生成。 */
const POLICY_PATCH_COLUMNS = {
  displayName: 'display_name',
  enabled: 'enabled',
  provider: 'provider',
  allowedModels: 'allowed_models',
  triggerClasses: 'trigger_classes',
  dayTokenLimit: 'day_token_limit',
  monthTokenLimit: 'month_token_limit',
  dayRequestLimit: 'day_request_limit',
  alertThresholdPct: 'alert_threshold_pct',
  modelMap: 'model_map',
} as const;

/**
 * 校验 update patch 并产出 (列名, 参数值) 列表（照 callerPatchAssignments 模式）。
 * 非白名单字段（含自有 __proto__ 等键）与空 patch 都抛错；null 原样入列
 * （month/day_request 上限的「无限」语义由库层可空列承载，管理 API 层负责拒绝）。
 */
function policyPatchAssignments(patch: PaygPolicyPatch): Array<readonly [column: string, value: unknown]> {
  const assignments: Array<readonly [column: string, value: unknown]> = [];
  for (const [key, value] of Object.entries(patch)) {
    // 必须用自有属性判断：普通索引访问会让 '__proto__' 命中 Object.prototype 上的访问器。
    if (!Object.hasOwn(POLICY_PATCH_COLUMNS, key)) {
      throw new Error(`payg policy update rejected: field '${key}' is not whitelisted`);
    }
    const column: string = POLICY_PATCH_COLUMNS[key as keyof typeof POLICY_PATCH_COLUMNS];
    assignments.push([column, value]);
  }
  if (assignments.length === 0) {
    throw new Error('payg policy update rejected: patch must contain at least one whitelisted field');
  }
  return assignments;
}

const POLICY_COLUMNS =
  'policy_id, display_name, enabled, provider, allowed_models, trigger_classes, ' +
  'day_token_limit, month_token_limit, day_request_limit, alert_threshold_pct, model_map, created_at, updated_at';

interface PolicyRow {
  policy_id: string;
  display_name: string;
  enabled: boolean;
  provider: string;
  allowed_models: string[];
  trigger_classes: string[];
  day_token_limit: string;
  month_token_limit: string | null;
  day_request_limit: string | null;
  alert_threshold_pct: number;
  model_map: Record<string, string>;
  created_at: Date;
  updated_at: Date;
}

/** pg 把 int8 以字符串返回；预算上限来自管理输入，量级远小于 2^53，转 number 安全。 */
function toPolicy(row: PolicyRow): PaygPolicyRecord {
  return {
    policyId: row.policy_id,
    displayName: row.display_name,
    enabled: row.enabled,
    provider: row.provider as PaygProvider,
    allowedModels: row.allowed_models,
    triggerClasses: row.trigger_classes,
    dayTokenLimit: Number(row.day_token_limit),
    monthTokenLimit: row.month_token_limit === null ? null : Number(row.month_token_limit),
    dayRequestLimit: row.day_request_limit === null ? null : Number(row.day_request_limit),
    alertThresholdPct: row.alert_threshold_pct,
    modelMap: row.model_map,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * payg_fallback_policies 的数据访问（list/get/create/update，无 delete）。
 * 构造收 QueryRunner：传连接池则各方法独立执行，传事务客户端则与调用方同事务
 * （管理路由把业务行与审计行绑在同一事务里，见 CallerService.inTransaction 模式）。
 */
export class PaygPolicyRepository {
  constructor(private readonly runner: QueryRunner) {}

  async list(): Promise<PaygPolicyRecord[]> {
    const result = await this.runner.query<PolicyRow>(
      `SELECT ${POLICY_COLUMNS} FROM payg_fallback_policies ORDER BY policy_id`
    );
    return result.rows.map(toPolicy);
  }

  async findByPolicyId(policyId: string): Promise<PaygPolicyRecord | null> {
    const result = await this.runner.query<PolicyRow>(
      `SELECT ${POLICY_COLUMNS} FROM payg_fallback_policies WHERE policy_id = $1`,
      [policyId]
    );
    const row = result.rows[0];
    return row ? toPolicy(row) : null;
  }

  /**
   * 创建 policy。policy_id 形态在这里先行拒绝（进程内提前失败），
   * 库层 CHECK `^pol-[a-z0-9-]{1,60}$` 兜底；管理服务层在入参校验时用同一正则。
   * 主键冲突（重复 policy_id）由 pg 23505 上抛，调用方按 409 映射。
   */
  async create(input: PaygPolicyCreateInput): Promise<PaygPolicyRecord> {
    if (!FALLBACK_POLICY_ID_PATTERN.test(input.policyId)) {
      throw new Error('payg policy create rejected: policy_id must match ^pol-[a-z0-9-]{1,60}$');
    }
    const result = await this.runner.query<PolicyRow>(
      `INSERT INTO payg_fallback_policies (
         policy_id, display_name, enabled, provider, allowed_models, trigger_classes,
         day_token_limit, month_token_limit, day_request_limit, alert_threshold_pct, model_map
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       RETURNING ${POLICY_COLUMNS}`,
      [
        input.policyId,
        input.displayName,
        input.enabled,
        input.provider,
        input.allowedModels,
        input.triggerClasses,
        input.dayTokenLimit,
        input.monthTokenLimit,
        input.dayRequestLimit,
        input.alertThresholdPct,
        input.modelMap,
      ]
    );
    const row = result.rows[0];
    if (!row) throw new Error('payg policy insert returned no row');
    return toPolicy(row);
  }

  /** 部分更新（含停用 enabled=false）；policy 不存在返回 null，updated_at 随写刷新。 */
  async update(policyId: string, patch: PaygPolicyPatch): Promise<PaygPolicyRecord | null> {
    const assignments = policyPatchAssignments(patch);
    const setClause = assignments.map(([column], index) => `${column} = $${index + 1}`).join(', ');
    const values = [...assignments.map(([, value]) => value), policyId];
    const result = await this.runner.query<PolicyRow>(
      `UPDATE payg_fallback_policies SET ${setClause}, updated_at = now()
       WHERE policy_id = $${assignments.length + 1}
       RETURNING ${POLICY_COLUMNS}`,
      values
    );
    const row = result.rows[0];
    return row ? toPolicy(row) : null;
  }
}
