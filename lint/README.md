# lint 基线

Biome lint 基线门禁：error 级诊断只减不增，存量问题进基线分期消化。

## 机制

- 配置在根 `biome.json`（Biome 2.6.12）：只扫 `services/**`、`shared/**`、`web/console/src/**` 的 TS/TSX 与 `scripts/**/*.mjs`；dist、node_modules、pocs、docs、openspec、.worktrees 排除。
- `npm run lint`（= `node scripts/lint-baseline.mjs`）跑 `biome lint --reporter=json`，把 severity=error 的诊断按 (文件, 规则) 聚合计数，与 `lint/baseline.json` 比对。
- 基线内且计数不超过基线的条目豁免；基线外新条目或计数超过基线的，打印明细并退出 1。
- warning 与 info 级诊断不进门禁（本配置下「未使用变量/未使用 import」是 warning 级，也不会失败）。
- `npm run lint:raw`（= `biome lint`）供人工查看全部诊断，不作为门禁，退出码 1 属预期（有存量诊断）。
- formatter 在 `biome.json` 里 `enabled: false`：本仓库不跑 `biome format`，不存在格式化写回路径。

## 基线文件

`lint/baseline.json` 字段：

- `generatedAt`：生成时间。**只在条目实际变化时刷新**——条目无变化时 `--update` 保持文件原样（无 diff），便于纯校验场景。
- `biomeVersion`：生成基线时的 Biome 版本。
- `entries`：`(file, rule, count)` 数组，按文件、规则排序。
- `burndown`：计数最高的前三类规则，即下面的分期修复项。

## 分期修复项

首轮基线（23 条 error）计数最高的三类规则，后续 change 分期清零，每清一批用 `--update` 缩基线：

| 规则 | 计数 | 分布 |
| :--- | :--- | :--- |
| `lint/a11y/useSemanticElements` | 9 | web/console 管理页（PoolPage 3、CallersPage 2 等 7 个文件）：用 div/span 承担了 button 等语义角色 |
| `lint/suspicious/noAssignInExpressions` | 5 | `web/console/src/testing/fakeAdminApi.ts` 3、`services/agy-shell/src/vendor/` 2：表达式内赋值 |
| `lint/correctness/useExhaustiveDependencies` | 4 | web/console 的 hooks（usePageData、usePagination 等 4 个文件）：useEffect/useMemo 依赖不全 |

vendor 目录（`services/agy-shell/src/vendor/`）的条目按原样迁入策略优先级最低。

## 更新基线

```sh
node scripts/lint-baseline.mjs --update
```

`--update` 重写 `lint/baseline.json`。约束：

- 只允许两种场景：首轮生成、修复分期项后计数下降。
- 计数上升或新增条目时使用 `--update`，必须随本 change 的说明写清原因与后续修复计划，评审不过不予合入。
