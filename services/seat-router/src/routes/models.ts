import type { FastifyInstance } from 'fastify';

import { createRpmGuardHook } from '../admission/rpm-limiter.js';
import type { RpmConsumer } from '../admission/rpm-limiter.js';
import type { CallerAuthHook } from '../auth/caller-auth.js';
import { matchModelPattern } from '../callers/validation.js';

/**
 * `GET /v1/models`（specs/caller-access「模型与通道授权 / 查询可用模型」场景）。
 *
 * - 必须通过接入方鉴权（callerAuthHook）；不要求并发租约（design §4 第 5 步）。
 * - 只返回本接入方被授权的模型：精确 pattern 直接对目录匹配，`foo-*` 族 pattern
 *   收录目录中所有 `foo-` 前缀条目；不返回其他接入方的授权信息。
 * - RPM：preHandler 链在 callerAuth 之后追加 RPM 限制器钩子（design §4 第 6 步），
 *   `GET /v1/models` 与其他 `/v1/*` 模型 API 一致地受接入方 RPM 约束；
 *   计数在共享 Redis 的滑动窗口内，超限返回 429 并携带秒级 Retry-After。
 */

/**
 * 一期内置模型目录（占位）：目前只收录 spec 场景点名的模型 `agy-gemini-4-carbon`。
 * design 未枚举完整模型清单（见 design「Open Questions」：首批模型清单由 E6 联调前确认），
 * Task 7 的模型转发管线将用真实目录来源替换本常量；届时同步扩展本文件过滤逻辑的输入。
 */
export const MODEL_CATALOG: readonly string[] = ['agy-gemini-4-carbon'];

/** 按授权 pattern 过滤目录：精确名直接命中，`foo-*` 收录全部 `foo-` 前缀条目；空 pattern 列表得空结果。 */
export function authorizedModels(patterns: readonly string[]): string[] {
  return MODEL_CATALOG.filter((model) => matchModelPattern(model, patterns));
}

/** /v1/models 响应里 model 对象的 owned_by 常量（与 assistant-adapter 同署名）。 */
const MODELS_OWNED_BY = 'jupiter';

/** created 取进程加载时刻（进程内恒定；本服务无每模型元数据源，不虚构更精确的值）。 */
const MODELS_CREATED_UNIX_SECONDS = Math.floor(Date.now() / 1000);

export interface ModelsRouteDeps {
  /** 接入方鉴权 preHandler（Task 5）。 */
  callerAuth: CallerAuthHook;
  /** 接入方 RPM 限制器（Task 6，共享 Redis 滑动窗口）。 */
  rpmLimiter: RpmConsumer;
}

export function registerModelsRoutes(app: FastifyInstance, deps: ModelsRouteDeps): void {
  const rpmGuard = createRpmGuardHook({ consumer: deps.rpmLimiter });
  app.get('/v1/models', { preHandler: [deps.callerAuth, rpmGuard] }, async (request) => {
    const patterns = request.callerModelPatterns ?? [];
    const models = authorizedModels(patterns);
    // OpenAI 兼容形状（与 assistant-adapter 的 /v1/models 同款）：New API 等接入方
    // 的「获取模型列表」按 data[].id 解析。models 数组是旧字段，兼容期保留，
    // 移除时同步清理本注释、E6 记录与 model-access 集成测试。
    return {
      object: 'list',
      data: models.map((model) => ({
        id: model,
        object: 'model',
        created: MODELS_CREATED_UNIX_SECONDS,
        owned_by: MODELS_OWNED_BY,
      })),
      models,
    };
  });
}
