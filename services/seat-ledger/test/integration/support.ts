import { type Client, Client as PgClient } from 'pg';

/**
 * 本地开发默认连接串，与 services/seat-ledger/compose.yaml 中的凭据一致。
 * 注意端口是 5433（jupiter-ledger-postgres），不要与主检出 seat-router 的 5432 容器混淆。
 * 集成测试强制要求显式提供 DATABASE_URL，不静默回退到该默认值。
 */
export const DEFAULT_DATABASE_URL = 'postgres://postgres:postgres@localhost:5433/seat_ledger';

/**
 * 集成测试需要真实 PostgreSQL。未设置 DATABASE_URL 时直接失败，
 * 提示开发者先 `docker compose up -d` 再以默认连接串运行。
 */
export function integrationDatabaseUrl(): string {
  const url = process.env.DATABASE_URL?.trim();
  if (!url) {
    throw new Error(
      'DATABASE_URL is not set. seat-ledger integration tests need a local PostgreSQL: ' +
        'run `docker compose up -d` in services/seat-ledger, then re-run with ' +
        `DATABASE_URL=${DEFAULT_DATABASE_URL}.`
    );
  }
  return url;
}

/** 管理连接：不带台账 search_path，测试中用于建删 schema、清表等管理操作。 */
export async function createAdminClient(databaseUrl: string): Promise<Client> {
  const client = new PgClient({ connectionString: databaseUrl });
  await client.connect();
  return client;
}

/** 回到空台账数据库：整个 schema 级联删除（含 pgmigrations 记账表与五张业务表）。 */
export async function dropLedgerSchema(client: Client): Promise<void> {
  await client.query('DROP SCHEMA IF EXISTS seat_ledger CASCADE');
}

/** 每个测试前清空五张业务表，保证用例互不干扰。 */
export async function truncateLedgerTables(client: Client): Promise<void> {
  await client.query(
    'TRUNCATE seat_ledger.attempts, seat_ledger.identity_usage_daily, seat_ledger.identity_usage_weekly, seat_ledger.usage_snapshots, seat_ledger.reconciliation_reports'
  );
}

/** 台账 attempts 表的全部可写列（种子行允许覆盖的键，多余键直接报错防测试笔误）。 */
const ATTEMPT_COLUMNS = [
  'attempt_id',
  'correlation_id',
  'new_api_request_id',
  'caller_id',
  'model',
  'channel',
  'identity_id',
  'scope',
  'pod',
  'slot',
  'internal_session_id',
  'status',
  'error_class',
  'switched_identity',
  'attempt_no',
  'first_chunk_ms',
  'total_ms',
  'query_count',
  'prompt_tokens',
  'candidates_tokens',
  'thoughts_tokens',
  'cached_tokens',
  'total_tokens',
  'quotatype',
  'received_at',
  'started_at',
  'finished_at',
  'window_reset_at',
] as const;

export type AttemptSeedRow = Partial<Record<(typeof ATTEMPT_COLUMNS)[number], unknown>> & {
  attempt_id: string;
  correlation_id: string;
  caller_id: string;
  model: string;
  channel: 'channel1' | 'channel2';
  identity_id: string;
};

/**
 * 直插 seat_ledger.attempts 种子行（绕过 LedgerClient 写入路径），供查询 API 测试使用。
 * 未提供的列交由表默认值/NULL 处理；每行一条 INSERT，测试数据量小，不做批量优化。
 */
export async function seedAttempts(adminClient: Client, rows: AttemptSeedRow[]): Promise<void> {
  for (const row of rows) {
    const columns = ATTEMPT_COLUMNS.filter((column) => row[column] !== undefined);
    const placeholders = columns.map((_, index) => `$${index + 1}`);
    const values = columns.map((column) => row[column]);
    await adminClient.query(
      `INSERT INTO seat_ledger.attempts (${columns.join(', ')}) VALUES (${placeholders.join(', ')})`,
      values
    );
  }
}
