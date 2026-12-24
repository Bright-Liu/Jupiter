# Design: add-contracts-neutral-artifacts

## Context

契约包现状：TypeScript 侧运行时正本是 Zod（`shared/contracts/src/`，743 行），语言中立工件只有 `openapi/admin-api.yaml` 一份手写 OpenAPI（544 行，含完整参数、请求体、响应 schema 与错误组件）。配套 `test/admin-api-routes.test.ts` 以纯文本解析 seat-router 源码做路由双向比对。

台账 API（seat-ledger 已实现 8 路径 9 操作）无 OpenAPI。`services/seat-ledger/src/errors.ts` 定义 6 个局部错误码，其中 5 个不在全局 `ERROR_CODE_CATALOG`。zod 4 已实测原生 `z.toJSONSchema` 可用（draft 2020-12）。`add-console-ledger-live` 已合并归档（2026-12-24），其实施时台账 client 只能对源码手抄字段；ledger-api.yaml 现作为事后对照与回归守护物。

约束：contracts 包 MUST NOT 依赖或修改 `services/`、`web/` 下任何文件；实施启动门原为等 `add-assistant-adapter` 阶段二分支 `add-assistant-adapter-3x` 合并 master（两边都动根锁文件），该分支已于 2026-12-24 并入 master，门已满足。

## Goals / Non-Goals

**Goals:**

- 台账 API 获得与 admin-api.yaml 同深度的 OpenAPI：参数、请求体、成功响应、错误响应、角色与局部错误码齐全。
- 契约面获得生成式 JSON Schema，错误码与指标目录获得实际 JSON 数据，非 TS 消费方零工具链可用。
- 黄金向量按 `schema` / `policy` 分类，既验证结构工件，也钉住目录策略与缓存键行为。

**Non-Goals:**

- 排除项见 proposal.md Impact 节，不在 design 重复。
- 不改变任何契约语义，不把台账局部错误码收编进全局目录。
- 不承诺 OpenAPI 响应字段与 SQL projection 的自动化逐字段比对；本次做一次性静态核对，字段级持续守护留给后续接口测试。

## Decisions

### D1：ledger-api.yaml 手写，深度对齐 admin-api.yaml

每个操作必须包含：

- `operationId`、tags、summary、description。
- 路径参数与查询参数：名称、位置、必填、类型、默认值、枚举与上限。分页参数覆盖 page、page_size 及既有上限；筛选参数以路由解析代码为准。
- POST 请求体 schema：snapshots、reconciliation run、reconciliation newapi-import。
- 成功响应 schema：attempts 列表的 `items/total/page/page_size`、attempt 详情、aggregate 行、snapshots、reconciliation 与导入/运行结果。
- 错误响应：复用统一 `Error` 信封，引用 400、401、403、404、500 等实际可能状态。
- `x-allowed-roles`：三个 POST 为 `[admin]`，其余 GET 为 `[admin, ops]`。
- health/metrics 不入文档，与 admin-api.yaml 口径一致。

台账 6 个局部错误码在 `components` 中如实声明：`admin_auth_required` 401、`admin_role_denied` 403、`invalid_page_size` 400、`invalid_parameter` 400、`not_found` 404、`internal_error` 500。它们不加入全局 `ERROR_CODE_CATALOG`。

**备选否决**：只写路径和错误信封——无法解决 console 手抄响应字段的问题，也低于 admin-api.yaml 已有深度。

### D2：一致性测试复刻文本解析，不 import service

新增 `test/ledger-api-routes.test.ts`，只 `readFileSync` 源码文本：

1. 路由集合：解析 `routes/*.ts` 中 `app.<method>(` 后的路径（允许换行与空白），`:param` 转 `{param}`，与 OpenAPI 路径×方法双向比对。
2. 角色：解析同文件内守卫变量赋值（`requireAdmin` / `requireAnyAdmin`）及路由 options 中的 `preHandler`，得到每个操作的 admin/admin+ops 预期，与 `x-allowed-roles` 比对。
3. 局部错误码：解析 `services/seat-ledger/src/errors.ts` 的联合类型与 `STATUS_BY_CODE`，与 OpenAPI 声明的错误码及 HTTP 状态比对。

测试不得 import `services/seat-ledger`，不得把 service 加入 contracts 依赖。

同时把 admin 测试中“openapi 目录除本文件外无其他文档”的名不副实断言加强为精确文件集合 `{admin-api.yaml, ledger-api.yaml}`。

**备选否决**：import seat-ledger 构建产物做注入级校验——违反主规格“共享契约包”独立编译要求。

### D3：生成器使用 tsx，Zod 是 TS 侧唯一手工正本

- 新增 devDependency `tsx`，脚本 `scripts/generate-artifacts.ts`，命令 `npm run gen:artifacts`。
- 生成器直接 import `../src/index.js`，由 tsx 处理 TS 与 `.js` 映射；不需要先构建 dist。
- 输出到 `schemas/` 与 `data/`，JSON 使用两空格缩进和稳定键顺序，文件头或 `$comment` 标记 generated/do-not-edit。
- 漂移测试 import 同一生成器的纯函数，在内存中生成并与磁盘文件逐字节比较；不依赖 dist，也不修改工作区。
- TypeScript 侧运行时校验继续走 Zod；未来 Go 与非 TS 工具读取提交的 JSON 工件。

**备选否决**：`.mjs` 先 build 再 import dist——CLI 可行，但漂移测试会依赖可能过期的 dist 或被迫先构建，增加测试耦合。手写并行 JSON Schema——两处正本，漂移靠人盯。

### D4：生成清单

JSON Schema（6 个）：

| 工件 | 源 |
|---|---|
| `schemas/channel1-ledger-event.schema.json` | `channel1LedgerEventSchema` |
| `schemas/channel2-ledger-event.schema.json` | `channel2LedgerEventSchema` |
| `schemas/error-code-entry.schema.json` | `errorCodeEntrySchema` |
| `schemas/identity-state.schema.json` | `identityStateSchema` |
| `schemas/session-key-components.schema.json` | caller/identity key component 与 session digest schema |
| `schemas/metric-definition.schema.json` | `metricDefinitionSchema` |

实际目录数据（2 个）：

| 工件 | 源 | 内容 |
|---|---|---|
| `data/error-codes.json` | `ERROR_CODE_CATALOG` | 全部条目，含 draft、httpStatus、retry、channel、description |
| `data/metrics.json` | `METRIC_CATALOG` | 全部指标定义 |

`usageSource` 不在 channel2 台账事件 schema 中，不得写进生成器备注或向量。

### D5：向量分类与双消费

位置 `shared/contracts/fixtures/`：

- `manifest.json`：列出全部向量 id、类别、目标、文件与预期。
- `vectors/<id>.json`：单个向量的输入与预期，便于未来 Go 按文件读取。

`schema` 类：

- channel1/channel2 合法事件。
- 未知字段；`employee_email`、`prompt_text`、`new_api_token`、`employee_amount` 禁存代表键。
- 缺必填；非法 ISO 时间；合法/非法缓存键分量；七态合法值与未知状态。

这些由 `test/golden-vectors.test.ts` 喂 Zod，由 `test/schema-cross-validation.test.ts` 喂 ajv。

`policy` 类：

- draft 码不可用、可用码可用、未登记码不可用。
- 缓存键 build/parse 往返与非法分量拒绝。
- 未来 Go 读取同一 manifest 与 `data/error-codes.json` 实现同样判定；这类向量不要求 JSON Schema 表达函数行为。

明确排除：`usageSource: intermediate` 防双计、`usage.raw` 日志剥离、`*_local` 后缀。它们不是 contracts 规则，不得借“未知字段拒收”冒充已覆盖。

### D6：ajv 与格式校验

使用 `ajv/dist/2020` 匹配 JSON Schema draft 2020-12，并安装 `ajv-formats`、注册全部 formats。原因：Zod 的 `z.iso.datetime` 会拒绝非法时间，而 ajv 默认忽略 `format`；不注册 formats 会造成假的“双消费不一致”或漏检。

`errorCodeSchema` 与 `metricNameSchema` 的 `.refine()` 不生成独立 JSON Schema：错误码可用性由 `data/error-codes.json` 与 policy 向量表达；指标名已内联在 `metricDefinitionSchema.name` 的 regex 中。

### D7：依赖与锁文件

新增 devDependencies：`ajv`、`ajv-formats`、`tsx`。原与 `add-assistant-adapter` 阶段二分支 `add-assistant-adapter-3x` 撞根锁文件，该分支已于 2026-12-24 并入 master；开工前重跑 `npm install`，确认锁文件只有本 change 的增量。

## Risks / Trade-offs

- [OpenAPI 响应字段仍可能与实现漂移] → 本次任务逐字段对照 `PROJECTION_SQL`、路由返回对象与聚合/对账查询结果，并在验证报告记录核对范围；自动化字段级契约测试留待后续。
- [路由与守卫正则对注册风格敏感] → 允许 `app.post(` 后换行；若解析不到任何路由必须直接抛错，避免“空集合也算一致”。
- [zod 序列化或 ajv formats 版本变化导致漂移] → 钉住现有 zod 版本范围，新增依赖使用兼容版本；漂移测试与非法时间向量会显式暴露差异。
- [向量覆盖被误读为覆盖 agy-shell 映射规则] → spec、design、tasks 与 manifest 均明确排除 usageSource/raw；相应行为继续由 agy-runtime 测试负责。

## Migration Plan

纯增量工件与测试，无运行时行为变更，无部署影响。回滚=删除 `openapi/ledger-api.yaml`、`schemas/`、`data/`、`fixtures/`、生成器与新增测试，移除新增 devDependencies，并还原 admin 测试断言；现有 Zod 正本与服务不受影响。
