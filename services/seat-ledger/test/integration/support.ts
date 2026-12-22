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
