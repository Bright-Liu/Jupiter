/**
 * assistant-adapter 进程入口（spec 3.3、brief Task 8）。
 *
 * 本文件只做四件事，装配细节分别留在各模块（入口保持薄）：
 * 1. 读配置：loadConfig 校验环境变量，缺配置直接拒绝启动（错误消息只含变量名）；
 * 2. 拼装：准入存储连接池 + 准入 Redis + 单身份 selector + 尝试指标注册表 + 日志出口 →
 *    buildAdapterApp（路由、准入链、健康与指标端点、访问日志都在那里装配）；
 * 3. 启动：app.listen 后输出一行启动日志（只含 host/port，绝不含连接串或令牌）；
 * 4. 关闭编排：SIGTERM/SIGINT 触发 shutdownAdapter 固定序列
 *    （server.close → app.close → redis.close → pool.end，单步失败不阻断后续），
 *    序列本体与单元测试在 src/server/shutdown.ts。
 *
 * 拼装裁决（brief 未明说处的口径）：
 * - 单身份 identityId 取 config.assistantId：本部署的唯一身份就是配置的 GE 助手，
 *   该值只作台账/指标归因（IdentityLease.identityId），scope 带 channel1 前缀；
 * - 台账生产端（tasks 2.4）：createLedgerProducer 把 onLedger 接到 contracts
 *   组装（buildChannel1Event）+ LedgerEventWriter HTTP 上报，并保留一行脱敏关联
 *   日志。correlationId 与对外错误体的 request_id、响应头 x-request-id 同值，
 *   排障时拿 request_id 可以直接检索到对应的尝试；LEDGER_URL 缺省或
 *   LEDGER_ENABLED=false 时 writer 空实现，只剩关联日志（降级路径）；
 * - 连接池由 admission/pool.ts 创建：search_path 在连接建立时固定到 seat_control，
 *   空闲连接错误降级为 warn，连接串不依赖 options 参数；
 * - 启动不等待 Redis/PG 就绪：准入依赖故障时请求按 spec fail closed（503），
 *   依赖恢复后同一进程自愈（Redis 自动重连、探针每请求实时执行）。
 */

import { createAdmissionRedis } from '@jupiter/admission';
import { readFile } from 'node:fs/promises';
import { Registry } from 'prom-client';

import { createAdmissionPool } from './admission/pool.js';
import { ConfigError, loadConfig } from './config.js';
import { createSingleIdentitySelector } from './identity/single-identity.js';
import { createLedgerProducer } from './ledger/producer.js';
import { buildAdapterApp } from './server/app.js';
import { createLedgerWriterMetrics } from './server/ledger-writer-metrics.js';
import { createAttemptMetrics } from './server/metrics.js';
import { createGeCredentialMetrics } from './server/oauth-metrics.js';
import type { RequestLog } from './server/observability.js';
import { shutdownAdapter } from './server/shutdown.js';
import { StaticFallbackCredentialProvider } from './upstream/credentials.js';
import { CredentialFileStore } from './upstream/credential-files.js';
import { KubernetesSecretStore } from './upstream/k8s-secret-store.js';
import { OAuthRefreshTokenProvider } from './upstream/oauth-token-provider.js';
import { GE_REFRESH_LOCK_KEY, createRefreshLock } from './upstream/refresh-lock.js';
import { redactText } from './redact.js';

/** 本 change 的 OAuth Secret 名（与 deploy/k8s/assistant-adapter.yaml 逐字一致）。 */
const GE_OAUTH_SECRET_NAME = 'assistant-adapter-ge-oauth';
/** ServiceAccount 挂载的命名空间文件（集群内约定路径）。 */
const SA_NAMESPACE_FILE = '/var/run/secrets/kubernetes.io/serviceaccount/namespace';

/** 启动与运行期告警出口：一行 JSON，消息经脱敏。 */
const warnLog = (message: string): void => {
  console.warn(JSON.stringify({ msg: redactText(message) }));
};

main().catch((error: unknown) => {
  if (error instanceof ConfigError) {
    console.error(`assistant-adapter 启动失败: ${error.message}`);
  } else {
    // 启动期错误可能回显连接参数片段，先脱敏再输出。
    console.error(`assistant-adapter 启动失败: ${redactText(error instanceof Error ? error.message : String(error))}`);
  }
  process.exit(1);
});

async function main(): Promise<void> {
  const config = loadConfig(process.env);

  // 连接池：search_path 固定到 seat_control，空闲连接错误降级为脱敏后的 warn（admission/pool.ts）。
  const pool = createAdmissionPool(config.databaseUrl, {
    warn: (obj, msg) => {
      console.warn(JSON.stringify({ msg, ...obj }));
    },
  });
  // 连接层 error 事件经共享包兜底监听；这里接入脱敏后的结构化 warn（共享包 Task 8 交接项）。
  const redis = createAdmissionRedis(config.redisUrl, {
    warn: (obj, msg) => {
      const err = (obj as { err?: unknown }).err;
      const detail = err instanceof Error ? redactText(err.message) : undefined;
      console.warn(JSON.stringify({ msg, ...(detail !== undefined ? { error: detail } : {}) }));
    },
  });

  // 日志出口：一行一个 JSON 对象，msg 在前；台账行与逐请求访问日志共用。
  const log: RequestLog = {
    info: (obj, msg) => {
      console.log(JSON.stringify({ msg, ...obj }));
    },
  };

  const registry = new Registry();

  // 台账生产端（tasks 2.4）：LEDGER_URL 缺省或 LEDGER_ENABLED=false 时为空实现
  // （writer 降级），onLedger 退化为纯关联日志；故障不中断模型流（producer.ts）。
  const ledger = createLedgerProducer(config, log);

  // GE OAuth 凭据刷新运行时（add-ge-credential-refresh tasks 2.1/2.6）。
  // 双 provider 选择：凭据目录三键就位 → OAuth；缺位 → 静态 GE_BEARER_TOKEN
  // （StaticFallbackCredentialProvider 内部处理；目录缺位时行为与旧镜像一致）。
  const geFiles = new CredentialFileStore(config.geOAuth.credentialsDir, config.geOAuth.fileCacheTtlMs);
  // 命名空间取 SA 挂载文件（集群内必然存在）；读本机/测试环境缺失时 'unknown'，
  // 仅影响审计事件与回写定位，不影响刷新本体。
  let namespace = 'unknown';
  try {
    namespace = (await readFile(SA_NAMESPACE_FILE, 'utf8')).trim() || namespace;
  } catch {
    // 无 SA 挂载（本地/测试）：回写器同时失去凭据来源，下面一并关闭。
  }
  const oauthMetrics = createGeCredentialMetrics(registry);
  const oauthProvider = new OAuthRefreshTokenProvider({
    now: Date.now,
    readCredentials: (options) => geFiles.read(options),
    fetchImpl: fetch,
    tokenUrl: config.geOAuth.tokenUrl,
    refreshSkewSeconds: config.geOAuth.refreshSkewSeconds,
    refreshTimeoutMs: config.geOAuth.refreshTimeoutMs,
    backoffBaseMs: config.geOAuth.backoffBaseMs,
    backoffMaxMs: config.geOAuth.backoffMaxMs,
    invalidGrantRetryMs: config.geOAuth.invalidGrantRetryMs,
    // 回写器仅在开关开启且 SA 命名空间可读时装配；无 RBAC/确认不轮换时关开关。
    writer: config.geOAuth.rotationWritebackEnabled
      ? new KubernetesSecretStore({ namespace, secretName: GE_OAUTH_SECRET_NAME, logWarn: warnLog })
      : null,
    lock:
      config.geOAuth.refreshLockTtlMs > 0
        ? createRefreshLock(redis as never, GE_REFRESH_LOCK_KEY, config.geOAuth.refreshLockTtlMs)
        : null,
    events: (event) => {
      log.info(event, 'ge credential event');
    },
    metrics: oauthMetrics,
    // 通道一 v1 单身份：身份标识用通道别名（非密不透明标识，不是邮箱）。
    identityId: 'channel1-ge-oauth',
    secretRef: { namespace, name: GE_OAUTH_SECRET_NAME },
    logWarn: warnLog,
  });
  const provider = new StaticFallbackCredentialProvider({
    filesRead: () => geFiles.read(),
    oauth: oauthProvider,
    staticToken: config.bearerToken,
  });

  const app = buildAdapterApp({
    pool,
    redis,
    config,
    log,
    identitySelector: createSingleIdentitySelector({
      identityId: config.assistantId,
      scope: `channel1:${config.assistantId}`,
      internalSessionId: '', // 保留参数：本阶段不参与租约取值（single-identity.ts 注释）。
    }),
    // /metrics 与 executor 尝试指标共用同一注册表：拒绝计数与尝试指标一起暴露。
    metricsRegistry: registry,
    // 台账 writer 指标（tasks 2.6）：渲染前把 writer 队列/丢弃/死信/发送/关停
    // 计数差值同步进同一注册表；writer 降级（空实现）时计数恒零，序列仍可见。
    metricsSync: createLedgerWriterMetrics(registry, ledger.writer),
    // 非密凭据状态进 /health/ready（tasks 2.6）：刷新失败不改 ready 判定。
    credentialStatus: () => provider.status(),
    executor: {
      fetchImpl: fetch,
      provider,
      onLedger: ledger.onLedger,
      metrics: createAttemptMetrics(registry),
      // 工具模拟结构化事件（design D8）：与访问日志同一 JSON 出口。
      // 事件字段固定且脱敏（工具名哈希），event.msg 覆盖外层 msg 使行内
      // msg 恒为 tool_simulation，便于按事件类型检索。
      onToolEvent: (event) => {
        log.info(event, 'tool simulation event');
      },
    },
  });

  await app.listen({ port: config.port, host: '0.0.0.0' });
  console.log(JSON.stringify({ msg: 'assistant-adapter listening', host: '0.0.0.0', port: config.port }));

  // SIGTERM/SIGINT → 固定序列优雅关闭；二次信号不重复触发，序列完成后退出。
  let shuttingDown = false;
  const onSignal = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    void shutdownAdapter({
      server: app.server,
      app,
      // ledger.close（tasks 2.4）：在 app.close 排空在飞请求之后、redis/pool 之前
      // 有界排空台账批；producer.close 委托 writer.close（内部超时保护）。
      ledgerWriter: { close: () => ledger.close() },
      // oauth.close（tasks 2.6）：撤销刷新/回写定时器（在途请求有超时上限自然收尾）。
      oauth: { close: () => Promise.resolve(oauthProvider.close()) },
      redis,
      pool,
    })
      .then((results) => {
        for (const result of results) {
          if (!result.ok) {
            console.error(JSON.stringify({ msg: 'shutdown step failed', step: result.step, error: result.error }));
          }
        }
        process.exit(0);
      })
      .catch((error: unknown) => {
        console.error(JSON.stringify({
          msg: 'shutdown failed',
          error: redactText(error instanceof Error ? error.message : String(error)),
        }));
        process.exit(1);
      });
  };
  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);
}
