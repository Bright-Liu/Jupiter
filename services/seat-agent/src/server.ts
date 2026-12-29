/**
 * seat-agent 内部 HTTP 接口（tasks.md 3.4，冻结面：seat-router 按此消费，
 * 接口文档 services/seat-agent/docs/internal-api.md 与本文件同步维护）。
 *
 * 端点面（9 条）：
 * - GET  /healthz                          → podHealth 聚合（k8s 探针面，不挂认证）
 * - GET  /metrics                          → Prometheus 文本（自身 + 各实例聚合，不挂认证）
 * - GET  /v1/identities                    → {instances:[health()]}
 * - GET  /v1/identities/:identityId        → health() | 404 identity_not_found
 * - POST /v1/identities/:identityId/start  → 202 {state}；已注册 → 409 instance_busy；
 *                                            id 未过白名单（身份目录分配失败）→ 400
 * - POST /v1/identities/:identityId/stop   → 202 {state}；在途回合 >0 → 409 附 activeRounds
 * - POST /v1/identities/:identityId/rounds → 透传 agy-shell /v1/chat/completions
 * - POST /v1/rounds/:roundId/cancel        → 透传 agy-shell cancel；roundId 未知 → 404
 * - POST /v1/drain                         → 排空（drain.ts 实现经 opts.drain 注入）
 *
 * 本地错误码口径（{error:{code,message}} 统一包络）：
 * - identity_unavailable_local 带后缀 _local，是 pod 本地码，区别于 contracts 的 draft 码
 *   identity_unavailable——后者归通道调度（seat-router）语义「无可用坐席身份」，且
 *   error-codes.ts 纪律规定 draft 码服务实现 MUST NOT 使用，故本地拒绝另起后缀命名。
 * - identity_not_found 同理为本地码：contracts 可用集无非 draft 的 404 身份码。
 * - 其余本地码：invalid_identity_id / invalid_request / round_not_found /
 *   round_upstream_unreachable / drain_in_progress / instance_start_failed / unauthorized /
 *   instance_limit_reached（503，AGENT_MAX_INSTANCES 上限，tasks 2.3）/
 *   stop_not_supported（501，实例未实现停止面，tasks 2.4）。
 *
 * 回合转发（澄清 2 的 markBusy/markIdle 真实接线）：
 * - 实例非 ready/busy → 503（instance-state.ts 无 idle→busy 边，Task 9 遗留 4 的口径）；
 *   pod 排空中同理 503；无存活 shell 句柄 → 503。
 * - 转发前 markBusy、结算（应答完成/上游失败/客户端断开）markIdle，驱动 activeRounds
 *   计数供 reaper 空闲判定与 stop 守卫读取。
 * - 关联头映射：body.correlation_id → x-jupiter-correlation-id、body.attempt_id →
 *   x-jupiter-attempt-id（agy-shell 以 attempt-id 为 roundId）、body.session_key →
 *   x-agy-session；转发体剥离关联字段，只剩 OpenAI 面（model/messages/stream）。
 * - SSE 直通：上游 content-type 为 text/event-stream 时分片原样透传；客户端断开
 *   （响应 close 且未写完）→ abort 上游 fetch（断开即断上游）。分片透传由契约测试
 *   钉住；断开传播的全链路进程测试在 test/process/drain.test.ts 场景 d 覆盖。
 * - roundId 登记：转发前登记 attempt_id → identityId（cancel 路由的寻址面，也是
 *   Task 11 drain 未完成清单的数据源），结算注销。
 *
 * drain（tasks.md 4.1）：进入 pod 级 draining 标记、重复 drain → 409；真实排空在
 * drain.ts（等待在途回合、超时输出 {identityId, roundIds} 未完成清单、完成后停实例），
 * 由 main.ts 经 opts.drain 注入，调用点收敛在 drainFn——路由逻辑不变。排空执行器异常
 * 时复位标记允许重试；成功后标记保持（Pod 随退场）。未完成清单数据源是下方登记表，
 * 经 DrainContext 只读视图交给 drain 实现。
 *
 * 认证与绑定：/v1 组路由统一挂 createAuthHook（token 配置且 Bearer 不符 → 401，
 * 不进入处理器，故 start/stop/drain 等变更操作不执行）；/healthz 是 k8s 探针面不挂。
 * resolveListenHost：AGENT_SERVICE_TOKEN 未配置 → 强制 127.0.0.1（Task 9 语义不回退）。
 */
import { Readable } from 'node:stream';
import type { ReadableStream as NodeWebReadableStream } from 'node:stream/web';
import fastify from 'fastify';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { attemptIdSchema, correlationIdSchema } from '@jupiter/contracts';
import { createAuthHook } from './auth.js';
import { InvalidIdentityIdError, validateIdentityId } from './identity-dirs.js';
import { InstanceRegistry, type InstanceLike } from './instance.js';
import { renderAgentMetrics } from './metrics-render.js';

// fastify 模块扩充：shutdownHooks 由本文件 createServer 统一 decorate（#29 关停钩子），
// main.ts 经 app.shutdownHooks 消费。
declare module 'fastify' {
  interface FastifyInstance {
    shutdownHooks: ShutdownHooks;
  }
}

export interface ListenHostOptions {
  /** AGENT_SERVICE_TOKEN；未配置时强制回环。 */
  authToken?: string;
  /** AGENT_LISTEN_HOST；仅 token 已配置时生效，缺省 127.0.0.1。 */
  listenHost?: string;
}

/** server 绑定地址解析（简报 Step 4 逐字规则）。 */
export function resolveListenHost(opts: ListenHostOptions): string {
  if (opts.authToken === undefined) return '127.0.0.1';
  const host = opts.listenHost?.trim();
  return host !== undefined && host !== '' ? host : '127.0.0.1';
}

/** drain 未完成清单条目（spec：超时 MUST 返回 {identityId, roundIds}）。 */
export interface DrainUnfinished {
  identityId: string;
  roundIds: string[];
}

export interface DrainResult {
  completed: boolean;
  unfinished: DrainUnfinished[];
}

export interface DrainOptions {
  /** 排空等待上限（毫秒）；body.timeout_ms 缺省时取 drainTimeoutMs。 */
  timeoutMs: number;
  /**
   * 超时是否仍停实例（#29 SIGTERM 编排传 true，design D4「无论是否超时都 stop」）：
   * true 时超时路径也并行 stop 全部实例并注销（子进程清理不泄漏），结果仍
   * completed:false 带未完成清单；缺省 false 保持 /v1/drain 冻结契约（超时不强杀，
   * 实例停 draining，清场归调用方）。
   */
  stopOnTimeout?: boolean;
}

/**
 * 排空执行器的在途回合只读视图（Task 11）：roundId 清单的数据源（下方登记表）归属
 * 本文件，drain 实现经此快照读取，登记表归属与写入点不变。
 */
export interface DrainContext {
  listInFlight(): Array<{ identityId: string; roundId: string }>;
}

/**
 * 关停钩子（#29，harden-agy-runtime 2.7）：main.ts 的 SIGTERM/SIGINT 编排消费。
 * decorate 到 FastifyInstance 上（app.shutdownHooks）。
 */
export interface ShutdownHooks {
  /** 置 pod 级 draining 拒新回合（幂等：重复调用无害，draining 已 true 时仍是赋值）。 */
  beginShutdown(): void;
  /** 排空执行器的在途回合只读视图：waitForInFlightDrain / drain 复用同一数据源。 */
  drainContext: DrainContext;
}

/**
 * 排空实现（可替换注入面）：main.ts 注入 drain.ts 的真实排空（等待在途回合、超时输出
 * 未完成清单、完成后停实例）；缺省占位立即完成，供未注入的测试场景使用。
 * 本文件只定义调用点（路由 → drainFn）与在途回合视图，替换实现不改路由。
 */
export type DrainFn = (opts: DrainOptions, ctx: DrainContext) => Promise<DrainResult>;

/** drain 缺省超时（毫秒）；body.timeout_ms 与 opts.drainTimeoutMs 都未给时使用。 */
const DEFAULT_DRAIN_TIMEOUT_MS = 30_000;

/** rounds 请求体（冻结面）：stream 与 stream_options（tasks 3.4 additive）可选，其余必填。 */
interface RoundBody {
  correlation_id?: unknown;
  attempt_id?: unknown;
  session_key?: unknown;
  model?: unknown;
  messages?: unknown;
  stream?: unknown;
  /** add-anthropic-messages-api tasks 3.4：可选透传，仅放行 {include_usage?: boolean}。 */
  stream_options?: unknown;
}

/** 逐跳头（RFC 9110）：透传上游响应头时剥离，不跨代理传播。 */
const HOP_BY_HOP_HEADERS: ReadonlySet<string> = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'content-length',
]);

/** 校验 rounds 请求体；合法返回 null，非法返回错误消息（→ 400 invalid_request）。 */
function validateRoundBody(body: RoundBody): string | null {
  if (typeof body.correlation_id !== 'string' || !correlationIdSchema.safeParse(body.correlation_id).success) {
    return 'correlation_id 缺失或不满足 contracts 形态（8-128 位 [A-Za-z0-9._:-]）';
  }
  if (typeof body.attempt_id !== 'string' || !attemptIdSchema.safeParse(body.attempt_id).success) {
    return 'attempt_id 缺失或不满足 contracts 形态（att_<uuid>）';
  }
  if (typeof body.session_key !== 'string' || body.session_key === '') {
    return 'session_key 缺失或非字符串';
  }
  if (typeof body.model !== 'string' || body.model === '') {
    return 'model 缺失或非字符串';
  }
  if (!Array.isArray(body.messages)) {
    return 'messages 缺失或非数组';
  }
  if (body.stream !== undefined && typeof body.stream !== 'boolean') {
    return 'stream 需为布尔';
  }
  if (body.stream_options !== undefined) {
    if (typeof body.stream_options !== 'object' || body.stream_options === null) {
      return 'stream_options 需为对象';
    }
    const includeUsage = (body.stream_options as { include_usage?: unknown }).include_usage;
    if (includeUsage !== undefined && typeof includeUsage !== 'boolean') {
      return 'stream_options.include_usage 需为布尔';
    }
  }
  return null;
}

export interface SeatAgentServerOptions {
  authToken?: string;
  /** 仅用于日志装饰；绑定地址由 resolveListenHost 决定。 */
  listenHost?: string;
  /**
   * 新身份实例工厂（create + start，返回已就绪实例）；start 路由拉未知身份时调用。
   * main.ts 注入真实 IdentityInstance 工厂；缺省（未注入）时 start 未知身份 → 500。
   */
  instanceFactory?: (identityId: string) => Promise<InstanceLike>;
  /** 排空实现（Task 11 注入真实排空）；缺省为立即完成占位（见文件头 drain 占位说明）。 */
  drain?: DrainFn;
  /** body.timeout_ms 缺省时 drain 的等待上限（毫秒）；再缺省取 DEFAULT_DRAIN_TIMEOUT_MS。 */
  drainTimeoutMs?: number;
  /**
   * 每 Pod 实例上限（AGENT_MAX_INSTANCES，design D2）：start 路由在拉新身份前统计
   * 非 stopped 存量实例 + 在途启动数，达到上限拒绝 503 instance_limit_reached。
   * undefined（未注入）不设限（缺省测试场景）；main.ts 注入 config.maxInstances。
   */
  maxInstances?: number;
  /**
   * 上游熔断缓存闸开关（AGENT_HEALTH_GATE_ENABLED，#18，缺省 true）：true 时 rounds
   * 在状态检查后读实例健康观测缓存，ok===false 即 503 快速拒绝；false 关闭拦截
   * （退回仅由 agy-shell breaker 拒绝）。缓存未知（无观测/轮询失败）不拦截。
   */
  healthGateEnabled?: boolean;
}

/** 回合体上限（字节）：与 agy-shell 的 MAX_BODY_BYTES 同值，转发面不二次设限。 */
const MAX_BODY_BYTES = 8 * 1024 * 1024;

/**
 * rounds 转发超时（review-fix 4）：agy-shell 单回合缺省超时（AGY_SHELL_ROUND_TIMEOUT_MS
 * 缺省 300s，与 shutdownDrainTimeoutMs 缺省同源）一档之上（+60s）。此前转发无超时，
 * agy-shell 挂死时 fetch 永久悬挂、身份永久卡 busy；超时经 AbortSignal abort 后按
 * round_upstream_unreachable 502 回报（既有错误约定）。
 */
const ROUND_FORWARD_TIMEOUT_MS = 360_000;

/** cancel 转发超时（review-fix 4）：取消是轻量操作，10s 量级；超时同按 round_upstream_unreachable。 */
const CANCEL_FORWARD_TIMEOUT_MS = 10_000;

/** 组装内部接口服务：/healthz 聚合 + /v1 全路由（认证 hook 挂 /v1 组）。 */
export function createServer(registry: InstanceRegistry, opts: SeatAgentServerOptions = {}): FastifyInstance {
  const app = fastify({ logger: false, bodyLimit: MAX_BODY_BYTES });
  const auth = createAuthHook(opts.authToken);

  // pod 级排空标记：drain 进入即置位（成功后保持——Pod 随之退场；执行器异常复位允许重试）。
  // 置位期间 rounds 路由 503 identity_unavailable_local（排空中不接新回合）。
  let draining = false;
  // drain 执行器：缺省为立即完成占位；main.ts 注入 drain.ts 的真实排空（Task 11）。
  const drainFn: DrainFn =
    opts.drain ??
    (async (): Promise<DrainResult> => {
      // 占位实现：completed 恒 true、unfinished 恒空（未注入 drain 时的测试缺省）。
      return { completed: true, unfinished: [] };
    });

  // 在途回合登记表：attempt_id（= agy-shell roundId）→ identityId。
  // 写入点：rounds 转发前；注销点：回合结算（应答完成/上游失败/客户端断开/cancel 透传后）。
  const inFlightRounds = new Map<string, { identityId: string }>();

  // drain 执行器的只读视图：登记表快照投影（Task 11 未完成清单的数据源）。
  const drainCtx: DrainContext = {
    listInFlight: () => [...inFlightRounds].map(([roundId, tracked]) => ({ roundId, identityId: tracked.identityId })),
  };

  // 关停钩子（#29，harden-agy-runtime 2.7）：SIGTERM 编排先 beginShutdown 置 draining
  // （拒新回合，与 /v1/drain 同一标记），再经 drainContext 复用排空等待语义。
  // decorate 到 app 暴露给 main.ts；beginShutdown 幂等（重复调用无害）。
  app.decorate('shutdownHooks', {
    beginShutdown: (): void => {
      draining = true;
    },
    drainContext: drainCtx,
  } satisfies ShutdownHooks);

  // 新身份拉起的并发去重：同一未知身份的并发 start 共享同一次工厂调用（防双 spawn）。
  const startInFlight = new Map<string, Promise<InstanceLike>>();
  const startIdentity = (identityId: string): Promise<InstanceLike> => {
    const pending = startInFlight.get(identityId);
    if (pending !== undefined) return pending;
    const factory = opts.instanceFactory;
    if (factory === undefined) {
      return Promise.reject(new Error('seat-agent 未配置实例工厂（instanceFactory），无法拉起新身份'));
    }
    const started = factory(identityId)
      .then((inst) => {
        registry.add(inst);
        return inst;
      })
      .finally(() => {
        startInFlight.delete(identityId);
      });
    startInFlight.set(identityId, started);
    return started;
  };

  /** 客户端断开检测：响应 close 且尚未写完 → 断开（agy-shell 同款 res.on('close') 口径）。 */
  const onClientDisconnect = (reply: FastifyReply, cb: () => void): void => {
    reply.raw.on('close', () => {
      if (reply.raw.writableEnded) return;
      cb();
    });
  };

  app.get('/healthz', async () => registry.podHealth());

  // /metrics（#25，harden-agy-runtime 2.1）：Prometheus 文本格式，不挂认证，暴露面与
  // /healthz 同级（只读观测聚合）。聚合自身指标 + 各实例回环 /internal/metrics，
  // 单实例源不可达降级跳过（渲染层吞错），整体仍 200。
  app.get('/metrics', async (_req, reply) => {
    const body = await renderAgentMetrics(registry);
    return reply.header('content-type', 'text/plain; version=0.0.4; charset=utf-8').code(200).send(body);
  });

  // /v1 路由统一挂认证 hook（封装作用域只影响本组路由）。
  app.register(async (v1) => {
    v1.addHook('preHandler', auth);
    v1.get('/v1/identities', async () => ({
      instances: registry.list().map((inst) => inst.health()),
    }));
    v1.get('/v1/identities/:identityId', async (request, reply) => {
      const { identityId } = request.params as { identityId: string };
      const inst = registry.get(identityId);
      if (inst === undefined) {
        await reply.code(404).send({ error: { code: 'identity_not_found', message: `no instance ${identityId}` } });
        return;
      }
      return inst.health();
    });

    // ---- start：拉起新身份（冻结面：已注册实例一律 409，仅未注册身份可 start）----
    v1.post('/v1/identities/:identityId/start', async (request, reply) => {
      const { identityId } = request.params as { identityId: string };
      const existing = registry.get(identityId);
      if (existing !== undefined) {
        // 简报逐字：实例已 ready → 409 instance_busy。对任意已注册态（含 starting/idle/
        // unhealthy/draining/stopped）统一 409：start 只拉新身份，存量实例生命周期走
        // stop/drain/健康面；identityId 重建语义归调度 change，不在本冻结面。
        await reply.code(409).send({
          error: {
            code: 'instance_busy',
            message: `identity ${identityId} 已注册（state=${existing.state}），start 仅用于拉起新身份`,
          },
        });
        return;
      }
      // 身份目录分配失败的前置守卫：identityId 先过白名单（allocateIdentityDir 同一正则），
      // 不合法 → 400，实例不创建。
      try {
        validateIdentityId(identityId);
      } catch {
        await reply.code(400).send({
          error: { code: 'invalid_identity_id', message: 'identityId 不匹配白名单 ^[a-z0-9][a-z0-9._-]{0,63}$' },
        });
        return;
      }
      // 每 Pod 实例上限（#26，design D2）：存量非 stopped 实例 + 在途启动数（工厂
      // resolve 后才进注册表，startInFlight 补这段并发窗口）达到上限 → 503 拒拉新身份。
      // 上限是容量条件而非状态冲突，可重试，故 503 而非 409；body 只附 limit/active 计数。
      if (opts.maxInstances !== undefined) {
        const active = registry.list().filter((existingInst) => existingInst.state !== 'stopped').length + startInFlight.size;
        if (active >= opts.maxInstances) {
          await reply.code(503).send({
            error: {
              code: 'instance_limit_reached',
              message: `pod 实例数已达上限（${active}/${opts.maxInstances}），不拉起新身份`,
            },
            limit: opts.maxInstances,
            active,
          });
          return;
        }
      }
      try {
        const inst = await startIdentity(identityId);
        await reply.code(202).send({ state: inst.state });
      } catch (err) {
        if (err instanceof InvalidIdentityIdError) {
          // 防御路径：工厂内部目录分配再拦一次（路由已前置校验）。
          await reply.code(400).send({
            error: { code: 'invalid_identity_id', message: 'identityId 不匹配白名单 ^[a-z0-9][a-z0-9._-]{0,63}$' },
          });
          return;
        }
        await reply.code(500).send({
          error: {
            code: 'instance_start_failed',
            message: `实例启动失败：${err instanceof Error ? err.message : String(err)}`,
          },
        });
      }
    });

    // ---- stop：强制停止（在途回合 >0 引导先 drain）----
    v1.post('/v1/identities/:identityId/stop', async (request, reply) => {
      const { identityId } = request.params as { identityId: string };
      const inst = registry.get(identityId);
      if (inst === undefined) {
        await reply.code(404).send({ error: { code: 'identity_not_found', message: `no instance ${identityId}` } });
        return;
      }
      const activeRounds = inst.health().activeRounds;
      if (activeRounds > 0) {
        // 简报逐字：在途回合 >0 → 409 并附 {activeRounds}，引导调用方先 drain。
        await reply.code(409).send({
          error: { code: 'instance_busy', message: `identity ${identityId} 有 ${activeRounds} 个在途回合，先 POST /v1/drain` },
          activeRounds,
        });
        return;
      }
      if (inst.stop === undefined) {
        // #26（design D2）：未实现强制停止面是接口能力缺失，501 而非误用的 500
        // instance_start_failed（启动失败码与停止语义无关）。
        await reply.code(501).send({ error: { code: 'stop_not_supported', message: '实例不支持 stop（未实现强制停止面）' } });
        return;
      }
      await inst.stop();
      // 停止注销（#26，design D2）：stop 成功即从注册表移除、释放名额，同 identityId
      // 可重新 start。state 守卫：桩实例 stop 后可能仍是 ready（桩不改状态），真实
      // IdentityInstance.stop() 完成后必为 stopped——守卫让注销只跟随真实停止语义。
      if (inst.state === 'stopped') registry.remove(identityId);
      await reply.code(202).send({ state: inst.state });
    });

    // ---- rounds：透传 agy-shell /v1/chat/completions ----
    v1.post('/v1/identities/:identityId/rounds', async (request, reply) => {
      const { identityId } = request.params as { identityId: string };
      const inst = registry.get(identityId);
      if (inst === undefined) {
        await reply.code(404).send({ error: { code: 'identity_not_found', message: `no instance ${identityId}` } });
        return;
      }
      // 冻结口径：实例非 ready/busy → 503 identity_unavailable_local。本地码后缀 _local
      // 区别于 contracts draft 码 identity_unavailable（通道调度语义，draft 码实现 MUST NOT
      // 使用）；转换表无 idle→busy 边（Task 9 遗留 4），空闲/不可服务实例一律在此拒绝。
      if (inst.state !== 'ready' && inst.state !== 'busy') {
        await reply.code(503).send({
          error: { code: 'identity_unavailable_local', message: `identity ${identityId} 状态 ${inst.state}，不接新回合` },
        });
        return;
      }
      // 上游熔断缓存闸（#18，harden-agy-runtime 2.2）：状态检查通过后读实例健康观测
      // 缓存，ok===false（degraded）即快速拒绝。agy-shell breaker 是最终裁决，本闸只是
      // 缓存优化：开关关闭或缓存未知（无观测/轮询失败）都不拦截。
      const degraded = (opts.healthGateEnabled ?? true) ? inst.healthDegraded?.() : undefined;
      if (degraded !== undefined) {
        await reply.code(503).send({
          error: {
            code: 'identity_unavailable_local',
            message: `identity ${identityId} 上游熔断（${degraded.reason}），暂不接新回合（agy-shell breaker 为最终裁决）`,
          },
        });
        return;
      }
      if (draining) {
        await reply.code(503).send({
          error: { code: 'identity_unavailable_local', message: 'pod 排空中，不接新回合' },
        });
        return;
      }
      const port = inst.shell?.port;
      if (port === undefined) {
        await reply.code(503).send({
          error: { code: 'identity_unavailable_local', message: `identity ${identityId} 无存活 agy-shell 句柄` },
        });
        return;
      }
      const body = (request.body ?? {}) as RoundBody;
      const invalidMessage = validateRoundBody(body);
      if (invalidMessage !== null) {
        await reply.code(400).send({ error: { code: 'invalid_request', message: invalidMessage } });
        return;
      }

      const correlationId = body.correlation_id as string;
      const attemptId = body.attempt_id as string;
      const roundId = attemptId; // agy-shell 口径：roundId = attempt-id 头
      // review-fix 2：同 attempt_id 在途回合存在时拒绝重复派发（409）——旧逻辑 set 覆盖，
      // 先结算者会删掉后者的登记（cancel 打不中、drain 清单漏计），agy-shell 侧同样拒绝。
      if (inFlightRounds.has(roundId)) {
        await reply.code(409).send({
          error: { code: 'round_conflict', message: `attempt ${roundId} 已有在途回合，拒绝重复派发` },
        });
        return;
      }
      inst.markBusy?.();
      inFlightRounds.set(roundId, { identityId });

      // 客户端断开即断上游：SSE 直通与长回合的传播通道（Task 11 随 drain 测试全链路覆盖）。
      const abort = new AbortController();
      let clientGone = false;
      onClientDisconnect(reply, () => {
        clientGone = true;
        abort.abort(new Error('client disconnected'));
      });

      try {
        const upstream = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-jupiter-correlation-id': correlationId,
            'x-jupiter-attempt-id': attemptId,
            'x-agy-session': body.session_key as string,
          },
          // 转发体剥离关联字段，只剩 OpenAI 面；stream_options 仅在有该字段时透传
          // （add-anthropic-messages-api tasks 3.4，agy-shell 已支持 include_usage）。
          body: JSON.stringify({
            model: body.model,
            messages: body.messages,
            ...(body.stream !== undefined ? { stream: body.stream } : {}),
            ...(body.stream_options !== undefined
              ? {
                  stream_options: {
                    include_usage:
                      (body.stream_options as { include_usage?: unknown }).include_usage === true,
                  },
                }
              : {}),
          }),
          // review-fix 4：客户端断开 abort 之外叠加转发超时（AbortSignal.any），agy-shell
          // 挂死不再悬挂；超时走下方 catch 按 round_upstream_unreachable 502。
          signal: AbortSignal.any([abort.signal, AbortSignal.timeout(ROUND_FORWARD_TIMEOUT_MS)]),
        });

        const contentType = upstream.headers.get('content-type') ?? 'application/json';
        if (contentType.includes('text/event-stream')) {
          // SSE 直通：响应头（去逐跳头）与分片原样透传；客户端断开经 abort 断上游，
          // 上游断流则分片流提前 close——两侧任一断，回合都经 stream close 结算。
          reply.code(upstream.status);
          upstream.headers.forEach((value, name) => {
            if (!HOP_BY_HOP_HEADERS.has(name.toLowerCase())) reply.header(name, value);
          });
          const chunks = Readable.fromWeb(upstream.body as NodeWebReadableStream);
          const settle = (): void => {
            inFlightRounds.delete(roundId);
            inst.markIdle?.();
          };
          chunks.on('close', settle); // end 与 destroy（断开/上游断）都触发 close
          await reply.send(chunks);
          return;
        }

        const payload = Buffer.from(await upstream.arrayBuffer());
        inFlightRounds.delete(roundId);
        inst.markIdle?.();
        await reply.code(upstream.status).header('content-type', contentType).send(payload);
      } catch (err) {
        inFlightRounds.delete(roundId);
        inst.markIdle?.();
        if (clientGone) {
          // 客户端已断开：socket 不可写，不再尝试回复（上游已随 abort 断开）。
          return;
        }
        await reply.code(502).send({
          error: {
            code: 'round_upstream_unreachable',
            message: `agy-shell 转发失败：${err instanceof Error ? err.message : String(err)}`,
          },
        });
      }
    });

    // ---- cancel：透传 agy-shell cancel（roundId 寻址走登记表）----
    v1.post('/v1/rounds/:roundId/cancel', async (request, reply) => {
      const { roundId } = request.params as { roundId: string };
      const tracked = inFlightRounds.get(roundId);
      if (tracked === undefined) {
        await reply.code(404).send({
          error: { code: 'round_not_found', message: `no in-flight round ${roundId}` },
        });
        return;
      }
      const port = registry.get(tracked.identityId)?.shell?.port;
      if (port === undefined) {
        // 登记在但上游句柄已消失（shell 死亡）：回合事实终止，注销后按不可达回报。
        inFlightRounds.delete(roundId);
        await reply.code(502).send({
          error: { code: 'round_upstream_unreachable', message: `round ${roundId} 所在身份无存活 agy-shell 句柄` },
        });
        return;
      }
      try {
        const upstream = await fetch(`http://127.0.0.1:${port}/internal/rounds/${encodeURIComponent(roundId)}/cancel`, {
          method: 'POST',
          // review-fix 4：取消转发加超时（10s 量级），agy-shell 挂死不再悬挂 cancel；
          // 超时走下方 catch 按 round_upstream_unreachable 502 回报。
          signal: AbortSignal.timeout(CANCEL_FORWARD_TIMEOUT_MS),
        });
        const payload = Buffer.from(await upstream.arrayBuffer());
        inFlightRounds.delete(roundId); // cancel 即终止：登记注销（chat 侧结算的 delete 幂等）
        await reply.code(upstream.status).header('content-type', upstream.headers.get('content-type') ?? 'application/json').send(payload);
      } catch (err) {
        inFlightRounds.delete(roundId);
        await reply.code(502).send({
          error: {
            code: 'round_upstream_unreachable',
            message: `agy-shell cancel 转发失败：${err instanceof Error ? err.message : String(err)}`,
          },
        });
      }
    });

    // ---- drain：排空（Task 11 前为占位，见文件头与 drainFn 注释）----
    v1.post('/v1/drain', async (request, reply) => {
      if (draining) {
        await reply.code(409).send({ error: { code: 'drain_in_progress', message: '排空已在进行中' } });
        return;
      }
      draining = true;
      const body = (request.body ?? {}) as { timeout_ms?: unknown };
      const timeoutMs =
        typeof body.timeout_ms === 'number' && Number.isFinite(body.timeout_ms) && body.timeout_ms > 0
          ? body.timeout_ms
          : (opts.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS);
      try {
        // 调用点收敛在 drainFn：main.ts 注入的真实排空（drain.ts）等待在途回合、
        // 超时回未完成清单、完成后停实例；路由逻辑（标记/409/200/500）不变。
        const result = await drainFn({ timeoutMs }, drainCtx);
        // spec：completed:false 也回 200（超时 MUST 返回未完成清单，非错误响应）。
        // review-fix 3：超时路径复位 pod 级 draining 标记（实例级 draining 语义由
        // drain.ts 保持）——旧逻辑超时不复位，重入 drain 恒 409，与文档「清场归调用方：
        // 再等完成」矛盾。完成路径标记保持（Pod 随退场，重复 drain 仍 409）。
        if (result.completed === false) draining = false;
        await reply.code(200).send(result);
      } catch (err) {
        // 执行器异常：复位标记允许重试（排空未完成，Pod 不应退场）。
        draining = false;
        await reply.code(500).send({
          error: { code: 'internal_error', message: `排空执行失败：${err instanceof Error ? err.message : String(err)}` },
        });
      }
    });
  });

  return app;
}
