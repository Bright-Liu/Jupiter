import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import { assertModelAllowed } from './model-access.js';
import type { ConcurrencyLimiterLike } from './concurrency-limiter.js';
import { AppError } from '../errors.js';
import type { CallerAuthHook } from '../auth/caller-auth.js';
import type { RpmConsumer } from './rpm-limiter.js';
import { createRpmGuardHook } from './rpm-limiter.js';

/**
 * 完整准入链（design.md §4 请求处理顺序、specs/caller-access、brief Task 7 Step 3）。
 *
 * 本文件是运行时正本（自 services/seat-router/src/admission/pipeline.ts 逐字迁入）；
 * seat-router 侧改为 re-export，行为零变化。唯一类型注入：原
 * `import type { ServiceMetrics } from '../observability/metrics.js'` 替换为本地最小
 * 结构接口 PipelineMetrics（只含 pipeline 实际调用的两个方法签名），seat-router 的
 * ServiceMetrics 类结构化满足该接口，装配与集成测试零改动。
 *
 * admissionHook 单个 preHandler 内按序串联（所有拒绝都发生在测试下游 / 模型调度之前）：
 * 1. caller auth（callerAuthHook：Bearer 鉴权 → key/caller 状态 → 来源 IP 白名单，Task 5）；
 * 2. model auth（从请求体解析模型名并检查授权，未授权或缺模型名都 403 fail closed）；
 * 3. RPM（复用 Task 6 的 createRpmGuardHook，计数在共享 Redis 滑动窗口）；
 * 4. concurrency（并发租约：acquire 成功后把租约挂到请求上下文，失败 429）。
 *
 * 租约生命周期：准入成功建立；onResponse、onError、onRequestAbort 三个生命周期钩子各调用
 * 一次幂等 release（同一次请求可能触发多个钩子，例如 handler 抛错时 onError 与 onResponse
 * 都会触发，release 幂等保证只算一次释放）。correlation ID 属于全局 onRequest 钩子
 * （app.ts 的 buildApp 已挂），不在本链重复处理。
 *
 * 准入依赖故障：RPM 与并发共用「非 AppError 一律转 503 `admission_store_unavailable`」的
 * 分层，与 caller-auth 先例同构；不使用任何缓存绕过（spec「准入基础设施故障」）。
 */

declare module 'fastify' {
  interface FastifyRequest {
    /** 已建立的并发租约；仅在准入成功后存在，生命周期钩子据此幂等释放。 */
    concurrencyLease?: { callerId: string; leaseId: string };
    /** 心跳停止函数；响应结束时与释放一并调用。 */
    concurrencyHeartbeatStop?: () => void;
    /** 通过模型授权的模型名；请求可观测钩子据此计入模型请求指标（未过准入时缺省）。 */
    admittedModel?: string;
  }
}

/**
 * pipeline 对指标注册表的最小使用面（原 ServiceMetrics 的 Pick 子集，按实际调用抽形）：
 * 并发租约建立/释放时维护 caller 并发仪表。只需要这两个方法签名；
 * seat-router 的 ServiceMetrics 结构化满足本接口（typecheck 证明）。
 */
export interface PipelineMetrics {
  /** 并发租约建立：该 caller 在途回合数加一（在准入链 acquire 成功后调用）。 */
  concurrencyUp(callerId: string): void;
  /** 并发租约释放：该 caller 在途回合数减一（在幂等释放器确认租约存在后调用）。 */
  concurrencyDown(callerId: string): void;
}

export interface AdmissionDeps {
  /** 接入方鉴权 preHandler（含来源 IP 检查，Task 5）。 */
  callerAuth: CallerAuthHook;
  /** 接入方 RPM 限制器（Task 6，共享 Redis 滑动窗口）。 */
  rpmLimiter: RpmConsumer;
  /** 并发租约限制器（Task 7，共享 Redis hash 租约）。 */
  concurrency: ConcurrencyLimiterLike;
  /** 指标注册表（Task 8）：并发租约建立/释放时维护 caller 并发仪表；缺省不埋点。 */
  metrics?: Pick<PipelineMetrics, 'concurrencyUp' | 'concurrencyDown'>;
}

/** 完整准入 preHandler 的形态；推理路由以 `{ preHandler: admission }` 挂载。 */
export type AdmissionHook = (request: FastifyRequest, reply: FastifyReply) => Promise<void>;

/** 准入依赖（Redis）不可达：fail closed 返回 503 并携带 Retry-After。 */
function storeUnavailable(cause: unknown): AppError {
  return new AppError('admission store is unavailable', { code: 'admission_store_unavailable', cause });
}

/**
 * 模型授权步骤：从请求体解析模型名并检查 caller 的授权 pattern。
 * 缺失/非字符串模型名按「未明确授权」处理（403 model_not_allowed，fail closed），
 * 消息不回显请求体内容。
 */
async function modelAuthGuard(request: FastifyRequest, _reply: FastifyReply): Promise<void> {
  const caller = request.caller;
  if (!caller) {
    throw new AppError('caller identity missing before model check', { code: 'internal_error' });
  }
  const body = request.body;
  const model =
    typeof body === 'object' && body !== null ? (body as { model?: unknown }).model : undefined;
  if (typeof model !== 'string' || model.length === 0) {
    throw new AppError('request model is not authorized for this caller', { code: 'model_not_allowed' });
  }
  // 授权通过即记录命中的授权 pattern（评审 I1）：指标 model 标签值取 pattern 而非
  // 客户端原始模型串，基数上界 = 每 caller 授权 pattern 数 × caller 数。
  request.admittedModel = assertModelAllowed(model, request.callerModelPatterns ?? []);
}

/** 创建租约释放器（幂等）：停止心跳 → HDEL → 清空请求上下文 → 并发仪表减一。 */
function createLeaseReleaser(
  concurrency: ConcurrencyLimiterLike,
  metrics?: Pick<PipelineMetrics, 'concurrencyDown'>
) {
  return async function releaseRequestLease(request: FastifyRequest): Promise<void> {
    // 先停心跳再释放，缩小「续期与释放竞争」的时间窗；续期脚本自身的 HEXISTS 校验兜底。
    request.concurrencyHeartbeatStop?.();
    request.concurrencyHeartbeatStop = undefined;
    const lease = request.concurrencyLease;
    request.concurrencyLease = undefined;
    if (!lease) return;
    await concurrency.release(lease.callerId, lease.leaseId);
    // 只有确认本请求持有租约才减一：释放器的幂等保证仪表不会因多钩子触发而重复扣减。
    metrics?.concurrencyDown(lease.callerId);
  };
}

/** 创建完整准入钩子：caller auth → model auth → RPM → concurrency，顺序即拒绝优先级。 */
export function createAdmissionHook(deps: AdmissionDeps): AdmissionHook {
  const { callerAuth, concurrency, metrics } = deps;
  const rpmGuard = createRpmGuardHook({ consumer: deps.rpmLimiter });
  const releaseRequestLease = createLeaseReleaser(concurrency, metrics);

  return async function admissionHook(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    // 1. caller auth（Bearer 鉴权、key/caller 状态、来源 IP）。错误语义由 callerAuthHook 负责。
    await callerAuth(request, reply);
    // 2. model auth（未授权模型在选择坐席与消耗上游额度之前拒绝）。
    await modelAuthGuard(request, reply);
    // 3. RPM（尝试次数；并发被拒时本次请求已计入 RPM，design §6 明确保留该语义）。
    await rpmGuard(request, reply);
    // 4. concurrency：建立租约并挂到请求上下文，等待生命周期钩子释放。
    const caller = request.caller;
    if (!caller) {
      // 装配错误（callerAuth 未写入身份）：按 500 fail closed，与 rpm-guard 的边界一致。
      throw new AppError('caller identity missing before concurrency check', { code: 'internal_error' });
    }
    try {
      // leaseId 由 limiter 内部生成；客户端可控输入（correlationId 等）不得进入租约 field
      //（Task 6 评审铁律，见 ConcurrencyLimiter.acquire 注释）。
      const result = await concurrency.acquire(caller.callerId, caller.maxConcurrency, Date.now());
      if (!result.allowed) {
        throw new AppError('caller concurrency limit exceeded', {
          code: 'caller_concurrency_limit_exceeded',
          retryAfter: result.retryAfter,
        });
      }
      request.concurrencyLease = { callerId: caller.callerId, leaseId: result.leaseId };
      request.concurrencyHeartbeatStop = concurrency.startHeartbeat(caller.callerId, result.leaseId);
      // 并发仪表加一：本进程视角的在途回合数（多副本部署时各副本各自累计，Prometheus 侧求和）。
      metrics?.concurrencyUp(caller.callerId);
    } catch (error) {
      if (error instanceof AppError) throw error;
      // Redis 不可达/超时等基础设施故障：拒绝新请求（503），绝不降级放行。
      throw storeUnavailable(error);
    }
    // 5. 客户端断开检测（实例级 onRequestAbort 钩子的补充，见 attachLeaseReleaseHooks 注释）：
    //    请求体已被 Fastify 消费完的场景下，部分 Node 版本不再发出 req 'close'/'aborted'，
    //    「响应流被销毁且未写完」是跨版本可靠的断开信号；正常完成时 writableEnded=true 不触发。
    reply.raw.on('close', () => {
      if (!reply.raw.writableEnded) void releaseRequestLease(request);
    });
  };
}

/**
 * 挂载并发租约的生命周期钩子（实例级，闭包持有并发限制器）：对没有租约的请求
 * （健康检查、被拒请求、管理 API）是一次 O(1) 的空检查，不产生 Redis 调用。
 * 传入 metrics 时在确认租约存在的释放路径上维护 caller 并发仪表（与 admissionHook
 * 共用同一个幂等释放器，重复触发不会重复扣减）。
 *
 * - onResponse：正常响应结束（含 501 占位、错误响应已发送的情形）。
 * - onError：handler 或下游钩子抛错；错误响应随后仍会触发 onResponse，release 幂等。
 * - onRequestAbort：Fastify 文档定义的客户端断开钩子（请求体未读完即断开的形态）。
 *   请求体已读完的断开由 admissionHook 里挂在 reply.raw 上的 close 监听兜住；
 *   两条路径都收敛到同一个幂等释放器，重复调用无副作用。
 */
export function attachLeaseReleaseHooks(
  app: FastifyInstance,
  concurrency: ConcurrencyLimiterLike,
  metrics?: Pick<PipelineMetrics, 'concurrencyDown'>
): void {
  const releaseRequestLease = createLeaseReleaser(concurrency, metrics);

  app.addHook('onResponse', releaseRequestLease);
  app.addHook('onError', releaseRequestLease);
  app.addHook('onRequestAbort', releaseRequestLease);
}
