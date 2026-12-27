/**
 * assistant-adapter 进程入口（spec 3.3、brief Task 8）。
 *
 * 本文件只做四件事，装配细节分别留在各模块（入口保持薄）：
 * 1. 读配置：loadConfig 校验环境变量，缺配置直接拒绝启动（错误消息只含变量名）；
 * 2. 拼装：PG 连接池 + 准入 Redis + 单身份 selector + 尝试指标注册表 →
 *    buildAdapterApp（路由、准入链、健康与指标端点都在那里装配）；
 * 3. 启动：app.listen 后输出一行启动日志（只含 host/port，绝不含连接串或令牌）；
 * 4. 关闭编排：SIGTERM/SIGINT 触发 shutdownAdapter 固定序列
 *    （server.close → app.close → redis.close → pool.end，单步失败不阻断后续），
 *    序列本体与单元测试在 src/server/shutdown.ts。
 *
 * 拼装裁决（brief 未明说处的口径）：
 * - 单身份 identityId 取 config.assistantId：本部署的唯一身份就是配置的 GE 助手，
 *   该值只作台账/指标归因（IdentityLease.identityId），scope 带 channel1 前缀；
 * - onLedger 现阶段落地台账草稿的单行 JSON（草稿字段全部结构化、无提示词与凭证）；
 *   channel1 完整事件组装需要的请求级 correlationId 尚不在 onLedger 端口入参里，
 *   待请求日志接入时随端口扩展补全（执行器与 attempt-event.ts 注释同口径）；
 * - 连接池由 admission/pool.ts 创建：search_path 在连接建立时固定到 seat_control，
 *   空闲连接错误降级为 warn，连接串不依赖 options 参数；
 * - 启动不等待 Redis/PG 就绪：准入依赖故障时请求按 spec fail closed（503），
 *   依赖恢复后同一进程自愈（Redis 自动重连、探针每请求实时执行）。
 */

import { createAdmissionRedis } from '@jupiter/admission';
import { Registry } from 'prom-client';

import { createAdmissionPool } from './admission/pool.js';
import { ConfigError, loadConfig } from './config.js';
import { createSingleIdentitySelector } from './identity/single-identity.js';
import { buildAdapterApp } from './server/app.js';
import { createAttemptMetrics } from './server/metrics.js';
import { shutdownAdapter } from './server/shutdown.js';
import { StaticTokenCredentialProvider } from './upstream/credentials.js';
import { redactText } from './redact.js';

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

  const registry = new Registry();
  const app = buildAdapterApp({
    pool,
    redis,
    config,
    identitySelector: createSingleIdentitySelector({
      identityId: config.assistantId,
      scope: `channel1:${config.assistantId}`,
      internalSessionId: '', // 保留参数：本阶段不参与租约取值（single-identity.ts 注释）。
    }),
    // /metrics 与 executor 尝试指标共用同一注册表：拒绝计数与尝试指标一起暴露。
    metricsRegistry: registry,
    executor: {
      fetchImpl: fetch,
      provider: new StaticTokenCredentialProvider(config.bearerToken),
      onLedger: (draft) => {
        console.log(JSON.stringify(draft));
      },
      metrics: createAttemptMetrics(registry),
    },
  });

  await app.listen({ port: config.port, host: '0.0.0.0' });
  console.log(JSON.stringify({ msg: 'assistant-adapter listening', host: '0.0.0.0', port: config.port }));

  // SIGTERM/SIGINT → 固定序列优雅关闭；二次信号不重复触发，序列完成后退出。
  let shuttingDown = false;
  const onSignal = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    void shutdownAdapter({ server: app.server, app, redis, pool })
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
