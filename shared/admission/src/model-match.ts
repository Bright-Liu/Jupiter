/**
 * 模型授权匹配（纯逻辑，不依赖数据库）。
 *
 * 本文件是运行时正本（自 services/seat-router/src/callers/validation.ts 逐字迁入）；
 * seat-router 侧改为 re-export，行为零变化。匹配语义：
 * 精确名直接比较；`foo-*` 按 `foo-` 前缀匹配。空列表表示全部拒绝（fail closed）。
 */

/**
 * 返回首个命中的模型授权 pattern（精确名或前缀 glob）；未命中返回 undefined。
 * 匹配逻辑的唯一实现：matchModelPattern 是它的布尔包装，读侧归一化（授权 pattern
 * 作为指标标签值，Task 8 评审 I1）也复用它，保证语义永不漂移。
 * 精确名直接比较；`foo-*` 按 `foo-` 前缀匹配。空列表表示全部拒绝（fail closed），
 * 绝不退化为全部允许；裸 `*` 即使意外入库也匹配不到任何模型。
 */
export function findMatchedModelPattern(model: string, patterns: readonly string[]): string | undefined {
  if (typeof model !== 'string' || model.length === 0) return undefined;
  if (!Array.isArray(patterns)) return undefined;
  for (const pattern of patterns) {
    if (typeof pattern !== 'string' || pattern.length === 0) continue;
    if (pattern.endsWith('*')) {
      const prefix = pattern.slice(0, -1);
      if (prefix.length > 0 && model.startsWith(prefix)) return pattern;
    } else if (pattern === model) {
      return pattern;
    }
  }
  return undefined;
}

/** 判断模型是否命中授权列表（findMatchedModelPattern 的布尔包装）。 */
export function matchModelPattern(model: string, patterns: readonly string[]): boolean {
  return findMatchedModelPattern(model, patterns) !== undefined;
}
