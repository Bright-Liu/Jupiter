import { randomBytes, randomUUID } from 'node:crypto';

import { hashApiKeySecret } from '@jupiter/admission';
import type { Redis } from 'ioredis';
import { type Client, Client as PgClient } from 'pg';

/**
 * assistant-adapter 准入集成测试的连接与种子脚手架（镜像 seat-router
 * test/integration/support.ts 的模式，本文件只服务本套件、不改其正本）。
 *
 * 与 seat-router 套件的差异：
 * - 环境变量名按 adapter 的 src/config.ts：ADAPTER_DATABASE_URL / ADAPTER_REDIS_URL；
 * - adapter 侧连接池只带 connectionString（src/index.ts 的生产装配），不执行
 *   onConnect SET search_path，因此 PgAdmissionStore 的无前缀表名依赖连接串自带的
 *   startup options（pg 客户端会把 `?options=-c search_path=...` 放进每条新连接的
 *   startup 包）。默认连接串演示了这一写法，部署侧同理；
 * - 种子用裸 SQL INSERT 复刻 seat_control.callers / api_keys / caller_models 列布局
 *   （列名正本：services/seat-router/migrations/20261222000000_init_platform_schema.js，
 *   fs 读文件当数据用、不 import 代码）；夹具 ID 统一带 itest-adp- 前缀，与
 *   seat-router 集成套件的种子共用同一物理库也互不污染；
 * - 密钥明文用本模块生成的随机材料（形态与 caller-auth.ts SECRET_FORMAT 一致），
 *   哈希走共享包 hashApiKeySecret，与 seat-router 管理面 createKey 同一哈希函数。
 */

/** 本地开发默认连接串（凭据与 services/seat-router/compose.yaml 一致）。 */
export const DEFAULT_DATABASE_URL =
  'postgres://postgres:postgres@localhost:5432/seat_router?options=-c%20search_path%3Dseat_control';

/**
 * 集成测试需要真实 PostgreSQL。未设置 ADAPTER_DATABASE_URL 时直接失败，
 * 提示先拉起依赖容器再以默认连接串运行（禁止静默回退，镜像 seat-router 口径）。
 */
export function integrationDatabaseUrl(): string {
  const url = process.env.ADAPTER_DATABASE_URL?.trim();
  if (!url) {
    throw new Error(
      'ADAPTER_DATABASE_URL is not set. assistant-adapter integration tests need a local PostgreSQL: ' +
        'run `docker compose up -d` in services/seat-router, then re-run with ' +
        `ADAPTER_DATABASE_URL='${DEFAULT_DATABASE_URL}'.`
    );
  }
  return url;
}

/** 本地开发默认 Redis 连接串（与 services/seat-router/compose.yaml 一致）。 */
export const DEFAULT_REDIS_URL = 'redis://localhost:6379/0';

/**
 * 集成测试需要真实 Redis。未设置 ADAPTER_REDIS_URL 时直接失败（口径与
 * integrationDatabaseUrl 一致）。
 */
export function integrationRedisUrl(): string {
  const url = process.env.ADAPTER_REDIS_URL?.trim();
  if (!url) {
    throw new Error(
      'ADAPTER_REDIS_URL is not set. assistant-adapter integration tests need a local Redis: ' +
        'run `docker compose up -d` in services/seat-router, then re-run with ' +
        `ADAPTER_REDIS_URL='${DEFAULT_REDIS_URL}'.`
    );
  }
  return url;
}

/** 本套件全部夹具行的统一前缀：caller_id 与键名都带它，清理按前缀圈定范围。 */
export const FIXTURE_PREFIX = 'itest-adp-';

/** RPM 计数键的键空间（键约定 seat:rpm:{callerId}，shared/admission rpm-limiter）。 */
const RPM_KEY_PATTERN = 'seat:rpm:*';

/** 并发租约键的键空间（键约定 seat:conc:{callerId}，shared/admission concurrency-limiter）。 */
const CONCURRENCY_KEY_PATTERN = 'seat:conc:*';

/** 管理连接：不带 startup options，因此 SQL 一律显式写 seat_control. 前缀。 */
export async function createAdminClient(databaseUrl: string): Promise<Client> {
  const client = new PgClient({ connectionString: databaseUrl });
  await client.connect();
  return client;
}

/**
 * 生成一把符合 caller-auth.ts SECRET_FORMAT 的随机明文：
 * sk-seat-<32 位小写 hex>.<43 位 base64url>。哈希由调用方用 hashApiKeySecret 计算。
 */
export function generateKeySecret(): string {
  return `sk-seat-${randomBytes(16).toString('hex')}.${randomBytes(32).toString('base64url')}`;
}

/** 生成一个本套件前缀的 caller_id（表 CHECK 要求 ^[a-z][a-z0-9-]{2,63}$，hex 片段满足）。 */
function newFixtureCallerId(): string {
  return `${FIXTURE_PREFIX}${randomBytes(8).toString('hex')}`;
}

/** seedCallerWithKey 的可调项；未给出的字段取「可用 caller」的缺省值。 */
export interface SeedCallerOptions {
  status?: 'enabled' | 'disabled';
  rpmLimit?: number;
  maxConcurrency?: number;
  /** 允许的来源网段；空数组 = 不限制（与生产语义一致）。 */
  allowedCidrs?: string[];
  /** 授权模型 pattern 列表，写入 caller_models。 */
  patterns?: string[];
  /** api_keys.status：'revoked' 生成已吊销 key。 */
  keyStatus?: 'active' | 'revoked';
}

/** seedCallerWithKey 的产物：caller_id 与可直接用作 Bearer 的明文密钥。 */
export interface SeededCaller {
  callerId: string;
  secret: string;
}

/**
 * 裸 SQL 播种一个 caller + 一把 API key + 授权模型 pattern，列布局逐列对齐
 * migrations/20261222000000_init_platform_schema.js：
 * - callers(caller_id, display_name, owner, status, rpm_limit, max_concurrency,
 *   allowed_cidrs)；created_at / updated_at 走 now() 缺省；
 * - api_keys(key_id, caller_id, key_prefix, key_hash, status)；expires_at、
 *   last_used_at、revoked_at 留 NULL，created_at 走 now()；
 * - caller_models(caller_id, pattern)；created_at 走 now()。
 * key_hash 用共享包 hashApiKeySecret 生成（与 seat-router 管理面同一哈希）。
 */
export async function seedCallerWithKey(
  admin: Client,
  options: SeedCallerOptions = {}
): Promise<SeededCaller> {
  const callerId = newFixtureCallerId();
  const status = options.status ?? 'enabled';
  const rpmLimit = options.rpmLimit ?? 600;
  const maxConcurrency = options.maxConcurrency ?? 30;
  const allowedCidrs = options.allowedCidrs ?? [];

  await admin.query(
    `INSERT INTO seat_control.callers
       (caller_id, display_name, owner, status, rpm_limit, max_concurrency, allowed_cidrs)
     VALUES ($1, $2, $3, $4, $5, $6, $7::text[])`,
    [callerId, 'adapter 集成测试接入方', 'itest-adp', status, rpmLimit, maxConcurrency, allowedCidrs]
  );

  const secret = generateKeySecret();
  const keyHash = hashApiKeySecret(secret);
  // key_prefix 是展示用前缀（表上无形态约束），取明文前 12 字符。
  await admin.query(
    `INSERT INTO seat_control.api_keys (key_id, caller_id, key_prefix, key_hash, status)
     VALUES ($1, $2, $3, $4, $5)`,
    [randomUUID(), callerId, secret.slice(0, 12), keyHash, options.keyStatus ?? 'active']
  );

  for (const pattern of options.patterns ?? ['ge-streamassist']) {
    await admin.query(
      'INSERT INTO seat_control.caller_models (caller_id, pattern) VALUES ($1, $2)',
      [callerId, pattern]
    );
  }

  return { callerId, secret };
}

/**
 * SCAN seat:rpm:* / seat:conc:*，只删除属于本套件 caller 的键
 * （键名含 itest-adp- 前缀），不触碰 seat-router 套件或运行中服务的键。
 */
export async function deleteFixtureAdmissionKeys(redis: Pick<Redis, 'scan' | 'del'>): Promise<void> {
  for (const pattern of [RPM_KEY_PATTERN, CONCURRENCY_KEY_PATTERN]) {
    let cursor = '0';
    do {
      const [next, keys] = await redis.scan(cursor, 'MATCH', pattern, 'COUNT', 100);
      cursor = next;
      const ours = keys.filter((key) => key.includes(FIXTURE_PREFIX));
      if (ours.length > 0) await redis.del(...ours);
    } while (cursor !== '0');
  }
}

/** 删除本套件播种的全部种子行（按 caller_id 前缀圈定；api_keys/caller_models 先于 callers）。 */
export async function deleteFixtureRows(admin: Client): Promise<void> {
  await admin.query(`DELETE FROM seat_control.api_keys WHERE caller_id LIKE '${FIXTURE_PREFIX}%'`);
  await admin.query(`DELETE FROM seat_control.caller_models WHERE caller_id LIKE '${FIXTURE_PREFIX}%'`);
  await admin.query(`DELETE FROM seat_control.callers WHERE caller_id LIKE '${FIXTURE_PREFIX}%'`);
}
