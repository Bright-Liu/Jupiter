# Tasks: add-contracts-neutral-artifacts

实施启动门：原门为等 `add-assistant-adapter` 阶段二分支 `add-assistant-adapter-3x` 合并 master（两边都动根锁文件，串行免冲突）；该分支已于 2026-12-24 并入 master，add-assistant-adapter 已归档，门已满足，可直接开工。代码落点全部在 `shared/contracts/` 与根锁文件，MUST NOT 修改 `services/` 与 `web/` 下任何文件。

## 1. 台账 API OpenAPI 与一致性测试

- [ ] 1.1 手写 `shared/contracts/openapi/ledger-api.yaml`，覆盖 8 路径 9 操作，并达到 admin-api.yaml 同等字段深度：每个操作的路径/查询参数、POST 请求体、成功响应 schema、错误响应、operationId；attempts 列表显式声明 `items/total/page/page_size`；三个 POST 标 `x-allowed-roles: [admin]`，其余 GET 标 `[admin, ops]`；声明 6 个局部错误码及 401/403/400/404/500 状态；预期 YAML 可解析、全部 `$ref` 可解析、状态码均为显式三位数字且无 default 通配。
- [ ] 1.2 新增 `test/ledger-api-routes.test.ts`：只读文本解析 `services/seat-ledger/src/routes/*.ts`，双向比对路径×方法；解析守卫变量与路由 `preHandler`，比对 `x-allowed-roles`；解析 `services/seat-ledger/src/errors.ts` 的联合类型和 `STATUS_BY_CODE`，比对文档局部错误码及状态；解析结果为空时直接失败，预期测试全绿。临时删除一条文档路径、改错一个角色和一个状态码，分别确认测试红灯后恢复。
- [ ] 1.3 逐字段核对 OpenAPI 与实现：attempts 对照 `PROJECTION_SQL` 和列表分页返回，aggregate/snapshots/reconciliation 对照各自查询投影、请求解析与返回对象，newapi-import/run 对照请求体和响应；预期验证报告记录每个操作的核对位置，无文档字段与实现不一致。
- [ ] 1.4 把 `test/admin-api-routes.test.ts` 的目录断言加强为精确文件集合 `{admin-api.yaml, ledger-api.yaml}`，预期 admin 与 ledger 两组 OpenAPI 一致性测试全部通过。

## 2. JSON Schema 与目录数据生成

- [ ] 2.1 新增 `scripts/generate-artifacts.ts`、`npm run gen:artifacts` 与 tsx devDependency：按 design D4 生成 6 个 schema 到 `schemas/`，并生成 `data/error-codes.json`、`data/metrics.json`；JSON 使用稳定键顺序并带 do-not-edit 标记；预期命令成功、产出 8 个文件，连续执行两次内容无变化。
- [ ] 2.2 新增 `test/artifact-drift.test.ts`：调用同一生成器的纯函数，在内存中重新生成并与提交的 schema/data 逐字节比较；预期全绿。临时修改一个 Zod schema、一条错误码描述和一个指标定义，分别确认漂移测试红灯后还原并重新生成。
- [ ] 2.3 安装 `ajv` 与 `ajv-formats`，新增 `test/schema-cross-validation.test.ts`：使用 `ajv/dist/2020` 并注册 formats，加载全部提交 schema；预期 draft 2020-12 编译无错误，且不存在需要外部文件解析的 `$ref`。

## 3. 黄金向量与双消费

- [ ] 3.1 新增 `fixtures/manifest.json` 与 `fixtures/vectors/<id>.json`：按 design D5 覆盖 schema 类与 policy 类向量，每条声明 `kind`、`target`、输入与预期；schema 类包含合法事件、未知字段与四个禁存代表键、缺必填、非法 ISO 时间、缓存键分量、七态；policy 类包含 draft/可用/未登记错误码和缓存键往返；预期 manifest 中每个 id 都有唯一向量文件，每个文件都被 manifest 引用。
- [ ] 3.2 新增 `test/golden-vectors.test.ts`：schema 类逐条调用对应 Zod schema，policy 类调用错误码可用性与缓存键 build/parse 逻辑；预期所有结果与 manifest 一致。测试注释明确 usageSource 防双计、raw 剥离与 `*_local` 不属于 contracts 向量范围，不为这三者新增夹具。
- [ ] 3.3 在 `test/schema-cross-validation.test.ts` 中对全部 schema 类向量执行 ajv 校验，预期与 Zod 判定完全一致，非法 ISO 时间在两侧均被拒；policy 类不传给 ajv，改由生成的 `data/error-codes.json` 与同一 manifest 校验。

## 4. 全量验证与登记

- [ ] 4.1 执行 `npm install`，预期根 `package-lock.json` 只有 ajv、ajv-formats、tsx 及其必要传递依赖的增量，无既有包版本漂移。
- [ ] 4.2 执行 `npm run typecheck --workspace @jupiter/contracts` 与 `npm test --workspace @jupiter/contracts`，预期类型检查通过、Test Files 全部成功且无 failed 测试；执行 `openspec validate add-contracts-neutral-artifacts --strict`，预期 Change is valid。
- [ ] 4.3 在 change 验证报告或 tasks 完成注记中记录：启动门确认（add-assistant-adapter-3x 已于 2026-12-24 并入 master）、8 路径 9 操作字段核对位置、新增依赖清单、向量数量与分类；不修改 `services/`、`web/` 文件，以 `git status --short` 核对改动范围符合 proposal Impact。
