/**
 * PAYG 付费兜底运行时迁移（add-payg-fallback-guard tasks 1.8，design 4.2/4.3）：
 * seat_control 下扩展 callers 三列 + 创建 payg_settings 与 payg_fallback_policies。
 *
 * 设计依据：openspec/changes/add-payg-fallback-guard/design.md 第 4 节。
 * 所有对象以显式 `schema: 'seat_control'` 限定，与 20261222000000_init_platform_schema
 * 一致，无论连接的 search_path 是什么，表只会落在 seat_control，绝不触碰 New API
 * 在 public 中的表。仅提供 up：本 change 不提供 down migration（回滚保留数据与
 * 元数据；新列默认 false/空数组/NULL，旧代码不受影响）。
 *
 * callers 三列（caller 显式授权，design 4.1/4.2）：
 * - fallback_enabled：默认 false，缺省即拒绝兜底（默认零付费流量红线）。
 * - allowed_fallback_families：text[]，应用层 Zod 限定元素 ∈ FALLBACK_FAMILY_VALUES
 *   = ['official-api']（契约正本 shared/contracts/src/ledger-event.ts）；空数组=拒绝。
 * - fallback_policy_id：不建跨表外键强约束（policy 停用不物理删、保留审计，与
 *   caller 只停用同口径）；引用完整性（指向启用中的 policy）由服务层校验。
 *
 * payg_settings（单行运行时配置，config_key 固定 'global'）：
 * - enabled/kill_switch 默认 false：DB 行缺失时也按 false（design 4.1）。
 * - active_policy_id 一期仅登记、不参与授权判定：4.1 判定链只认 caller 的
 *   fallback_policy_id（评审 P1-2 定案），二期再评估全局缺省策略。
 * - version 由仓库层条件更新自增（库层默认 1），用于并发冲突检测。
 *
 * payg_fallback_policies（显式授权与预算分组）：
 * - policy_id 'pol_' 前缀 + 小写字母数字连字符，库层 CHECK 与服务层正则同口径。
 * - trigger_classes 默认不含 upstream_403（条款类熔断默认不兜底，design 5.1）。
 * - day_token_limit NOT NULL 且 >=0（0 语义=拒绝全部）；month_token_limit 与
 *   day_request_limit 库层可空表达「无限」，一期管理 API 拒绝 NULL 强制填预算。
 * - model_map：内部模型 pattern → Google 官方模型名的显式映射，防路径注入。
 */

const SCHEMA = 'seat_control';

const TRIGGER_CLASS_VALUES = ['pool_exhausted', 'upstream_429', 'upstream_403', 'upstream_timeout'];

/**
 * @param {import('node-pg-migrate').MigrationBuilder} pgm
 */
export async function up(pgm) {
  pgm.addColumns(
    { schema: SCHEMA, name: 'callers' },
    {
      fallback_enabled: {
        type: 'boolean',
        notNull: true,
        default: false,
        comment: 'PAYG 付费兜底显式授权开关（默认 false=拒绝兜底，add-payg-fallback-guard）',
      },
      allowed_fallback_families: {
        type: 'text[]',
        notNull: true,
        default: '{}',
        comment: '允许的兜底家族集合，元素限 official-api（FALLBACK_FAMILY_VALUES），空数组=拒绝',
      },
      fallback_policy_id: {
        type: 'text',
        comment: '绑定的 fallback policy（pol_ 前缀）；指向启用中的 policy 由服务层校验',
      },
    },
  );

  pgm.createTable(
    { schema: SCHEMA, name: 'payg_settings' },
    {
      config_key: { type: 'text', notNull: true, primaryKey: true, check: "config_key = 'global'" },
      enabled: {
        type: 'boolean',
        notNull: true,
        default: false,
        comment: 'PAYG 兜底全局开关；缺行按 false（默认零付费流量红线）',
      },
      kill_switch: {
        type: 'boolean',
        notNull: true,
        default: false,
        comment: '紧急全停；与 Redis 即时键 payg:kill 双轨，键存在即拒绝新付费调用',
      },
      active_policy_id: {
        type: 'text',
        comment: '一期仅登记不参与授权判定（design 4.3：判定链只认 caller 的 fallback_policy_id）',
      },
      version: { type: 'bigint', notNull: true, default: 1 },
      updated_by: { type: 'text', comment: '最后写操作的管理 actor（审计主体，非密钥）' },
      updated_at: { type: 'timestamptz', notNull: true, default: pgm.func('now()') },
    },
  );
  pgm.sql(`COMMENT ON TABLE ${SCHEMA}.payg_settings IS
    'PAYG 付费兜底运行时配置（单行）。红线：默认全 false；任何付费流量必须全局开关与 caller 显式授权同时成立（验收 #26）。'`);

  pgm.createTable(
    { schema: SCHEMA, name: 'payg_fallback_policies' },
    {
      policy_id: {
        type: 'text',
        notNull: true,
        primaryKey: true,
        check: "policy_id ~ '^pol-[a-z0-9-]{1,60}$'",
      },
      display_name: { type: 'text', notNull: true },
      enabled: {
        type: 'boolean',
        notNull: true,
        default: false,
        comment: '停用 policy 不可被新授权引用（服务层校验）；不提供物理删除',
      },
      provider: {
        type: 'text',
        notNull: true,
        check: "provider IN ('gemini-dev', 'vertex')",
        comment: '官方 provider：gemini-dev（Gemini Developer API）或 vertex（Vertex AI）',
      },
      allowed_models: {
        type: 'text[]',
        notNull: true,
        default: '{}',
        comment: '可兜底的内部模型 pattern 集合；空数组=拒绝全部（spec「空模型列表拒绝」）',
      },
      trigger_classes: {
        type: 'text[]',
        notNull: true,
        default: '{pool_exhausted,upstream_429,upstream_timeout}',
        check: `trigger_classes <@ ARRAY['${TRIGGER_CLASS_VALUES.join("', '")}']::text[]`,
        comment: '允许触发兜底的失败类别；upstream_403 默认排除（条款类熔断不兜底）',
      },
      day_token_limit: {
        type: 'bigint',
        notNull: true,
        check: 'day_token_limit >= 0',
        comment: '日 token 上限（0=拒绝全部）；平台自我保护闸，不等同 GCP 账单数字',
      },
      month_token_limit: {
        type: 'bigint',
        check: 'month_token_limit IS NULL OR month_token_limit >= 0',
        comment: '月 token 上限；NULL=库层允许无限，一期管理 API 拒绝 NULL 强制填预算',
      },
      day_request_limit: {
        type: 'bigint',
        check: 'day_request_limit IS NULL OR day_request_limit >= 0',
        comment: '日请求数上限；NULL 同上',
      },
      alert_threshold_pct: {
        type: 'integer',
        notNull: true,
        default: 80,
        check: 'alert_threshold_pct BETWEEN 1 AND 100',
        comment: '告警阈值百分比（用量比首次达到即产生去重告警事件）',
      },
      model_map: {
        type: 'jsonb',
        notNull: true,
        default: '{}',
        comment: '内部模型 pattern → Google 官方模型名映射；未映射模型拒绝兜底（防路径注入）',
      },
      created_at: { type: 'timestamptz', notNull: true, default: pgm.func('now()') },
      updated_at: { type: 'timestamptz', notNull: true, default: pgm.func('now()') },
    },
  );
  pgm.sql(`COMMENT ON TABLE ${SCHEMA}.payg_fallback_policies IS
    'PAYG 兜底授权与预算分组：一组 allowed_models、触发类别、日/月上限与 provider 选择。删除一律用 enabled=false 停用，保留审计关联。'`);
}
