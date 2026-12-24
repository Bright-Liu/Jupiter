# Verification Report: add-contracts-neutral-artifacts

验证日期：2026-12-24。执行方式：主会话拆分四个文件集互不相交的子任务，两波并行派发，全量验证由主会话收口。

## 启动门确认

- 启动门：等 add-assistant-adapter 阶段二分支 add-assistant-adapter-3x 合并 master（两边都动根锁文件，串行免冲突）。
- 确认：该分支已于 2026-12-24 并入 master，add-assistant-adapter 已归档（openspec/changes/archive/2026-12-24-add-assistant-adapter/），门已满足。本 change 实际开工于其合并之后。

## 测试与校验结果

- `npm test --workspace @jupiter/contracts`：12 文件 186 测试全部通过。基线 53 → 生成器/漂移/编译 +22 → 路由一致性 +8 → 黄金向量与双消费 +103。
- `npm run typecheck --workspace @jupiter/contracts`：通过。
- `openspec validate add-contracts-neutral-artifacts --strict`：首次执行失败——「台账 API 契约」Requirement 正文 531 字符超 500 上限（strict 将 WARNING 升格为失败）。修正：正文精简，双向比对与 errors.ts 映射细节由既有 Scenario 承载（行为不变）；复验输出 `Change 'add-contracts-neutral-artifacts' is valid`。
- `npm run gen:artifacts` 幂等：连跑两次逐字节一致。
- 改动范围核对：`git diff master --name-only` 顶层仅 `openspec/`（change 目录）、`package-lock.json`、`shared/`；`services/` 与 `web/` 零改动，符合 proposal Impact。

## 新增依赖清单（任务 4.1）

- devDependencies（shared/contracts）：ajv ^8.20.0、ajv-formats ^3.0.1、tsx ^4.23.16。
- 根 package-lock.json 仅 +22 行：新增 node_modules/tsx 条目与 contracts devDependencies 记录。ajv 与 ajv-formats 已在锁内（@fastify/ajv-compiler 依赖 ajv ^8.12.0、ajv-formats ^3.0.1，版本恰好满足），无新增条目；无既有包版本漂移。

## 台账 OpenAPI：8 路径 9 操作逐字段核对位置（任务 1.3）

| 操作 | 核对位置（实现 → 文档字段） |
|---|---|
| GET /ledger/v1/attempts | 路由+分页返回对象 routes/attempts.ts:149-174；行投影 ATTEMPT_PROJECTION attempts.ts:18-52；过滤解析 attempts.ts:94-116；分页规则 src/pagination.ts:42-71；列类型对照 migrations/20261222120000_init_ledger_schema.js:63-111 |
| GET /ledger/v1/attempts/{attemptId} | attempts.ts:176-186（404 于 182-184） |
| GET /ledger/v1/aggregate/models | routes/aggregate.ts:66-124；SELECT 87-96；行映射 104-116；total=distinct model 99-102 |
| GET /ledger/v1/aggregate/identities | aggregate.ts:126-148；parseKinds 41-57；since/until 缺省 130-139；行结构 shared/ledger-client/src/aggregate.ts:63-80 |
| GET /ledger/v1/snapshots | routes/snapshots.ts:210-235；SNAPSHOT_PROJECTION 34-47；过滤 129-147；列类型迁移 139-165 |
| POST /ledger/v1/snapshots | snapshots.ts:174-208；请求体 zod 54-70（strict）；禁存键 81-94,107-119；幂等 upsert 181-187；201 于 207 |
| GET /ledger/v1/reconciliation | routes/reconciliation.ts:258-281；过滤 132-154；REPORT_PROJECTION 与行类型 src/reconciliation/quota-diff.ts:23-69；列类型迁移 174-210 |
| POST /ledger/v1/reconciliation/run | reconciliation.ts:219-256；runBodySchema 42-61；parseWindow 105-117；返回 {report_rows, flagged} 237/255；threshold 缺省 5 src/config.ts:84-89 |
| POST /ledger/v1/reconciliation/newapi-import | reconciliation.ts:183-217；importBodySchema 63-74；INSERT 列映射 196-209；201 于 215 |

角色与错误核对：守卫 src/auth.ts:66-73（requireAdmin）、76-80（requireAnyAdmin）、40-56（401/403 触发）；守卫赋值 attempts.ts:147、aggregate.ts:64、snapshots.ts:171-172、reconciliation.ts:180-181（多行 app.post( 于 183-186）；六错误码 src/errors.ts:10-16 与 STATUS_BY_CODE 18-25；错误信封 src/app.ts:50-69。

结论：无文档字段与实现不一致。文档自检：8 路径、9 操作、x-allowed-roles 9 处、$ref 89 个全部文档内可解析、状态码全部显式三位数字、无 default 通配。

### 核对中的裁量点（登记备查）

1. aggregate/identities 实现只返回 `{items}` 不分页，文档如实只声明 items，不虚构 total/page/page_size（spec「列表响应 MUST 覆盖四字段」按 design D1 限定为分页列表）。
2. 403 标注在全部 9 个操作：sk-seat- 前缀 token 在任何路由都 403（auth.ts:50-54），属实际可能状态。
3. 400 拆 InvalidQuery（分页 GET，双码）与 InvalidParameter（POST 与 aggregate/identities，单码）两组件，六码状态映射精确。
4. bigint/numeric 列（token 五列、used_queries/used_tokens、对账计数、threshold_pct）按 pg 返回形态声明为 string；仅代码中 Number() 转换过的计数列声明 integer。
5. 查询参数不加 minLength：optionalString 把空串当未提供，描述注明。
6. Error 信封无 type 字段：seat-ledger 统一信封与 admin-api 不同，按实现写。
7. reconciliation 行 channel/ledger_kind 不加 enum：DB 无 CHECK，描述说明取值来源。

## 一致性测试红灯验证（任务 1.2，各自独立后还原）

1. 临时删除文档路径 /ledger/v1/attempts/{attemptId}：5 测试红（OpenAPI 缺少路径）。
2. GET attempts 的 x-allowed-roles 去掉 ops：仅角色测试红（守卫期望 admin, ops）。
3. getAttempt NotFound 404→400：仅状态测试红（与 STATUS_BY_CODE 不一致）。

## 工件生成与漂移红灯（任务 2.1/2.2）

- 生成 8 个文件：schemas/ 6 个 JSON Schema（draft 2020-12，zod 4 原生 z.toJSONSchema，io:input）；data/ 2 个目录数据（ERROR_CODE_CATALOG 13 条、METRIC_CATALOG 12 条，含 $comment generated 标记）。
- 三次红灯各自独立后还原：改 Zod schema（channel1/channel2 两工件红，报首个差异字节 offset）；改错误码描述（仅 error-codes.json 红）；改指标定义（仅 metrics.json 红）。

## 黄金向量（任务 3.1-3.3）

- 共 34 条：schema 类 24（合法事件×2、未知字段、禁存键×4、缺必填×2、非法 ISO 时间×2、缓存键分量 1+4、七态 7+1）；policy 类 10（draft 码×3 拒、可用码×2 过、未登记码×1 拒、缓存键往返 1+3）。
- 双消费同判：写前用临时脚本对全部计划样例做 Zod 与 Ajv2020+ajv-formats 两侧比对，零分歧后落盘；套件运行再次同判通过。非法 ISO 时间两侧均拒。
- manifest vector_count=34 与文件数一致，双向闭包由测试断言。
- 排除项已注记：usageSource 防双计、usage.raw 剥离、*_local 后缀不属于 contracts 向量范围，未为其新增夹具。

## 已知限制

- OpenAPI 响应字段与 SQL projection 的自动化逐字段比对未做（design Non-Goal），本次为一次性静态核对；字段级持续守护留待后续接口测试。
- aggregate/identities 无分页字段（见裁量点 1），消费方如需分页需先扩实现再扩文档。
