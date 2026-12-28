# Proposal

> ✅ **立项评审通过（2026-12-28，受用户委托代评）**：四工件经独立评审并完成 P1 修订（结论见本目录 review-notes.md）。实施放行：巡检自动化/子代理可创建 worktree 实施本 change，但必须遵守——任务内 BLOCKED-ON-USER/BLOCKED-ON-现场/烧额度与真实凭据项仍是硬门不得绕过；真实外部调用一律 mock；同文件串行合并纪律照 proposal 执行；绝不 git push。

## Why

台账能力的查询侧（attempts、aggregate、snapshots、reconciliation）已随 add-seat-ledger 与 add-console-ledger-live 归档，但**事件生产到入库的整条管道在运行态不存在**：三个生产端没有任何一条真实台账事件落进 seat-ledger 数据库，控制台台账页与调度聚合读到的是空表。与此同时，代码评审定位了 11 项已核实缺陷，其中 #39–#47 九组 P2 全部在本 change 收口。行号会漂移，以下定位一律以符号名为准。

### 管道不存在的证据

- **seat-ledger 没有事件写入端点**。`services/seat-ledger/src/routes/attempts.ts` 只注册 `GET /ledger/v1/attempts` 与 `GET /ledger/v1/attempts/:attemptId`；`routes/` 目录其余文件只有 aggregate 两个 GET、snapshots GET/POST、reconciliation GET/POST/run 与 newapi-import。没有 attempts/events 或 ingest 类 POST。
- **没有生产 writer 实例化**。全仓非测试代码不存在 `new LedgerEventWriter`。`shared/ledger-client/src/writer.ts` 的 `LedgerClient` 是 pg 直写实现，仅被 `services/seat-ledger/src/server.ts` 实例化一次，用途是 hung 扫描计数与关停 `close()`；该服务自身不产生事件，没有任何生产代码调用 `startAttempt`/`completeAttempt`。
- **通道一生产端只打日志**。`services/assistant-adapter/src/index.ts` 的 `executor.onLedger` 回调函数体只有 `log.info(event, 'attempt finished')`。`src/ledger/attempt-event.ts` 的 `buildChannel1Event` 与 `src/ledger/sink.ts` 的 `LoggingLedgerSink`/`InMemoryLedgerSink` 已实现且有单测，但生产装配没有引用它们；`assist-executor.ts` 的 `emitLedger` 只把未组装的草稿（`AttemptLedgerEvent`）推给回调。
- **通道二生产端只有日志 sink**。`services/agy-shell/src/server.ts` 装配处 `const sinks: LedgerSink[] = [createLogSink(log)]`，`main.ts` 以 `startShellServer(cfg)` 启动，没有 HTTP sink。`src/ledger-sink.ts` 的 `toChannel2LedgerEvent` 只接受 `kind==='end'`、`status==='success'`、`usageSource==='final'` 且用量可解析的事件；失败、取消、缺用量回合按设计抛 `UsageMissingError`/`IntermediateUsageError` 而不落任何记录，开始事件只进内存/日志 sink。
- **seat-agent 无台账写入代码**。`services/seat-agent/src/` 内 `ledger` 字样只出现在注释；`src/instance.ts` 组装 agy-shell 子进程环境时 `...process.env` 透传（先过 `sanitizeShellEnv`），是 LEDGER 变量传给 agy-shell 的现成通道，但自身不产事件。
- **部署与网络没有管道位置**。`deploy/k8s/` 全目录 grep 不到 `LEDGER_URL`/`LEDGER_WRITER_TOKEN`；`network-policies.yaml` 只放行 `web-console → seat-ledger:3100`，没有 assistant-adapter、seat-agent（agy-shell 与其同 Pod）到 seat-ledger 的 ingress 规则。

### 11 项已核实缺陷

1. **writer 关停不保证排空**：`shared/ledger-client/src/writer.ts` 的 `close()` 停定时器后，`if (this.processing) return` 直接放弃等待，且只 `drain` 一批一次；队列剩余与在途批次可能丢失，关停后也没有剩余计数。
2. **start 记录未做全字段校验**：`shared/ledger-client/src/events.ts` 的 `buildStartRecord` 只校验 `correlation_id`、`new_api_request_id` 与未知键集合，其余必填字段（caller_id、model、identity_id、attempt_no 等）没有走 Zod 正本，坏记录可进入队列与 INSERT 路径。
3. **error_class 词表错位，两个聚合计数恒为 0（#39）**：`services/assistant-adapter/src/errors.ts` 的 `errorClassFor` 产出 `upstream_status_429`、`upstream_status_403` 形态；而 `shared/ledger-client/src/aggregate.ts` 的 `recomputeAggregates` 与 `services/seat-ledger/src/routes/aggregate.ts` 的 models 端点都按字面 `error_class = '429'`/`'403'` 计数。形态不匹配使 `status_429_count`/`status_403_count` 在真实数据上恒为 0。contracts 的 `shared/contracts/src/error-codes.ts` 与 `ledger-event.ts` 是错误码与事件字段的唯一正本，但当前缺少错误分类词表与映射。
4. **额度核对未收敛到身份级（#40）**：`services/seat-ledger/src/reconciliation/quota-diff.ts` 的平台聚合 SQL `GROUP BY identity_id, model`（约 135–137 行），而官方快照按身份取最新一条（`DISTINCT ON (identity_id)`）。一个身份在窗口内使用多个模型时，每个模型分组都与身份级总量比较，必然产生虚高差额误报。
5. **identities 聚合没有分页（#41）**：`routes/aggregate.ts` 的 `GET /ledger/v1/aggregate/identities` 直接 `return { items: rows }`，没有同文件 models 路由已有的 `page`/`page_size`/`total` 分页壳，违反已归档 seat-ledger spec「所有列表 MUST 有默认页大小、最大页大小且响应 MUST 含总数」。
6. **缺 received_at 索引（#42）**：迁移 `migrations/20261222120000_init_ledger_schema.js` 已有 `(caller_id, finished_at)`、`(identity_id, finished_at)`、`(model, finished_at)` 与 `status='started'` 部分索引；attempts 列表固定 `ORDER BY received_at DESC`，无筛选首页与深分页走全表排序。
7. **查询与聚合没有强制时间范围上限（#43）**：`routes/attempts.ts` 的 `parseAttemptFilters` 接受任意跨度的 `from`/`to`，`/aggregate/models` 与 `/aggregate/identities`（显式给 `until` 时不加默认下界）可发起无界范围扫描，缺少最大跨度与缺省窗口兜底。
8. **没有保留期清理（#44）**：`services/seat-ledger/src` 内不存在 attempts/聚合表/快照的 DELETE 或 retention 作业，表无限增长，与 #43 叠加放大慢查询与存储风险。
9. **seat-ledger 生产日志关闭（#45）**：`src/app.ts` 为 `Fastify({ logger: false })`，非受控错误走 500 `internal_error` 响应时服务端没有任何错误日志，排障只能靠复现；响应体虽有 `request_id`，日志侧却无同一 ID 可关联。
10. **adapter 模型未授权口径不一致且入站无超时（#46）**：`services/assistant-adapter/src/protocol/openai-request.ts` 的 modelMap 未命中抛 `invalidRequest('model_not_allowed: ...')`，经 `errors.ts` 映射为 HTTP 400 `invalid_request`；而 seat-router 准入链对同类情况返回 403 契约码 `model_not_allowed`（contracts 错误码目录在册）。同一平台两种状态码与错误码。另 `src/server/app.ts` 以默认 `Fastify()` 启动，未设 `connectionTimeout`/`requestTimeout`/`headersTimeout`，慢连接可长期占用资源。
11. **seat-ledger 单元测试空跑报绿（#47）**：`services/seat-ledger/vitest.config.ts` 只 include `test/unit/**/*.test.ts` 且 `passWithNoTests: true`，而 `test/` 下只有 `integration/` 八个文件；`npm test` 匹配 0 个用例仍退出 0。`scripts/verify-all.sh` 第 15–16、71 行还把「绿灯属预期」写成注释，CI 无法发现回归。

## What Changes

### A. 事件生产 → 入库管道（当前不存在，本 change 新建）

1. **seat-ledger 新增内部批量写入端点**：`POST /ledger/v1/attempts/events`（路径在 design D1 定稿，备选 `/ledger/v1/ingest`），接收 contracts 定义的批量事件信封（开始记录与终态事件的判别联合），逐条 Zod 校验、批量落库，复用现有 attempts 表结构、`(correlation_id, attempt_no)` 唯一约束、`attempt_id` 主键与事务内聚合重算。响应给出 `accepted` 与逐条 `rejected`（序号、attempt_id、字段路径），定义批量上限、信封级 400 与部分失败语义。鉴权使用独立服务间写令牌 `LEDGER_WRITER_TOKENS`（选型见 design D2），错误响应沿用 contracts 与 seat-ledger 已注册错误码，不私造错误码与事件字段。
2. **`shared/ledger-client` writer 成为正式生产客户端**：保留有界队列、指数退避与计数骨架，传输从 pg 直写改为 HTTP 批量上报；`close()` 改为有界循环 drain 到空并等待在途批次，关停仍有剩余时输出剩余计数与丢弃指标；新增队列高水位/待发指标与背压策略（台账故障不阻塞模型主链路）；开始记录与结束事件全部走 Zod 全字段校验；坏记录隔离到逐条 rejected 死信计数与脱敏日志，不重试、不卡队列头。服务端落库所需的事务写入与聚合重算逻辑保留在 seat-ledger 服务侧复用，HTTP 客户端与服务端 PG 写入类拆分为两个导出面。
3. **三个生产端接入**：
   - **assistant-adapter（通道一）**：把已存在但未接线的 `buildChannel1Event` 与 sink 端口接入 `executor.onLedger` 出口；一次 GE `streamAssist` 成功查询计 `query_count=1`（GE 响应无 token usage，不伪造 token 数值，口径裁决见 design D6）；失败与取消草稿按既有契约映射为 failed 事件；sink 配置化，HTTP sink 失败时保留日志 sink 作为降级，台账故障不得中断流式响应。
   - **agy-shell / seat-agent（通道二）**：agy-shell 新增 HTTP LedgerSink，发出回合开始、完成（成功六 token 字段）、失败、取消与用量缺失五类记录；用量缺失按 contracts 新增的缺失标记形态表达（契约变更见 tasks 组 1），MUST NOT 伪造零值用量；seat-agent 经现有 `...process.env` 透传把 `LEDGER_URL`/`LEDGER_WRITER_TOKEN` 传给 agy-shell 子进程，自身不新增事件类型。
   - 两端均提供 `LEDGER_ENABLED`/`LEDGER_URL`/`LEDGER_WRITER_TOKEN` 配置；未配置 URL 时回退纯日志 sink，本地与测试行为不变。令牌与端点经 Secret/ConfigMap 注入，令牌 MUST NOT 进入日志。
4. **部署与网络**：`deploy/k8s/seat-ledger.yaml` 增加 `LEDGER_WRITER_TOKENS` Secret 键与批量/窗口/保留期配置项；`assistant-adapter.yaml`、`seat-agent.yaml` 增加 `LEDGER_URL`（ConfigMap）与 `LEDGER_WRITER_TOKEN`（Secret）env 接线；`network-policies.yaml` 新增同命名空间内 assistant-adapter、seat-agent（覆盖其 Pod 内 agy-shell）到 seat-ledger:3100 的 ingress 放行并更新文件头关系一览。本 change 只加 ingress 规则，不做 egress 隔离（属未立项的 harden-egress-network 边界）。只改仓库清单文件，不 apply、不操作集群。

### B. P2 正确性硬化（#39–#47 全部）

- **#39 error_class 词表统一**：在 `shared/contracts` 定义台账错误分类词表与 `classifyLedgerErrorClass` 映射（`upstream_status_429`/`caller_rpm_limit_exceeded`/`caller_concurrency_limit_exceeded` → 429 桶；`upstream_status_403`/`model_not_allowed`/`source_ip_not_allowed` → 403 桶；其余为未分类），生成 JSON/TS 数据工件与 policy 黄金向量；两处聚合 SQL 改用 contracts 派生的分类列表计数，黄金向量双消费（Zod + ajv）与漂移测试必须通过。
- **#40 额度核对身份级收敛**：`quota-diff.ts` 平台侧先按 `identity_id` 收敛（子查询或去掉 model 分组），再与身份级官方快照比较；模型维度下钻只进 note 或 aggregate-check，不产生身份级差额误报。
- **#41 identities 服务端分页**：复用 `parsePagination`，`queryIdentityUsage` 增加 limit/offset 与总数查询，响应统一为 `{ items, total, page, page_size }`，超上限走既有 `invalid_page_size`。
- **#42 received_at 索引**：新增续编号迁移（文件名时间戳晚于 `20261222120000`）创建 `attempts(received_at)` 索引，迁移可重跑、可在本地 PG 验证。
- **#43 时间范围强制上限**：新增 `LEDGER_QUERY_MAX_RANGE_DAYS`（缺省 31）；attempts 列表、两个 aggregate 端点、reconciliation 查询与 run 窗口统一校验最大跨度，缺省查询套默认窗口，超界返回 400 `invalid_parameter`。
- **#44 保留期清理**：新增可配置保留期作业（`LEDGER_RETENTION_DAYS`，attempts 缺省 180 天；聚合表/快照/报告缺省 400 天，0 表示关闭该类清理），分批 DELETE 限制单事务量，复用 hung scanner 的定时器与指标模式，清理动作写指标与脱敏日志。
- **#45 结构化日志**：seat-ledger 开启 Fastify logger，请求 ID 与 `X-Request-Id` 关联，错误处理器对 500 记录含 `request_id` 的 error 日志；redact 覆盖 Authorization/Cookie 与禁存字段，日志不记录请求体、查询串与令牌值（沿用 `src/app.ts` 现有脱敏边界注释）。
- **#46 adapter 口径与超时**：modelMap 未命中改为返回 403 与 contracts 码 `model_not_allowed`（消息保留脱敏后的模型回显）；Fastify 实例设置入站 `connectionTimeout`、`requestTimeout`、`headersTimeout`（配置化，缺省值大于上游 `GE_UPSTREAM_TIMEOUT_MS`），并验证 SSE 长流不被入站请求超时误杀。
- **#47 纯单元测试**：新建 `services/seat-ledger/test/unit/`，覆盖 pagination、auth（哈希比较/角色/越权）、时间范围与阈值纯函数、error_class 分类谓词、ingest 批量隔离（fastify inject + fake pool）；`vitest.config.ts` 移除 `passWithNoTests` 或设为 false，`scripts/verify-all.sh` 更新「空跑绿灯」注释与断言，使 0 用例非零退出。

## Non-goals

- 不改台账页、请求监控页等 `web/console` 前端：剩余五页与控制台操作归 `complete-console-operations`；本 change 只保证分页壳等响应契约不破坏已接线两页。
- 不做 scheduling 6.1 真机双副本集成：真机双副本与调度策略仍归 `add-seat-pool-scheduling`；本 change 只交付其依赖的真实聚合数据与身份级额度核对。
- 不做 egress 网络隔离、不启用 NetworkPolicy egress 白名单：归 `harden-egress-network`；本 change 仅追加 producer → seat-ledger 的 ingress 规则。
- 不重构台账表结构、不更换数据库、不引入消息队列：管道在现有 PostgreSQL schema 与 Fastify 进程内完成；死信只做计数与脱敏日志，不新建死信表/中间件。
- 不承担 New API 员工计费、不新增员工邮箱/提示词/令牌/金额字段；contracts strict 边界与禁存字段测试保持不变。
- 不在本 change 执行集群 apply、镜像推送或九江烧额度验收；真实 PG 集成与九江冒烟在 tasks 组 5 标注 DEFERRED，待用户批准与现场窗口。
- 不处理 `add-seat-ledger` 归档验证报告中的全部 11 条历史遗留（如 functional 账种产出、quota_diff 重复 run 去重、跨窗口暂态双计）；其中 #40–#44 相关项被本 change 吸收，其余仍归原登记渠道。

## 合并顺序建议

本 change 触碰三个生产端的装配面与多个活跃 change 相交，推荐**「底座先合、接线随各服务 change rebase、部署最后合」的两阶段顺序**：

1. **阶段一（共同底座，优先合入）**：contracts 错误分类词表与 ingest 信封/schema/黄金向量 → seat-ledger 写入端点、鉴权、迁移、聚合/分页/日志/单测（tasks 组 1、3、4 与组 2 的 writer 客户端部分）。这部分不修改 `services/assistant-adapter`、`services/agy-shell`、`services/seat-agent` 的运行装配，与在途特性零文件相交（仅改 `shared/` 与 `services/seat-ledger/`）。
2. **阶段二（生产接线，rebase 后合入）**：adapter、agy-shell/seat-agent 的 sink 接线与 `deploy/k8s` 清单、网络策略（tasks 组 2 生产端部分与组 5）。建议排在同文件活跃特性 change 之后合入或由本 change 主动 rebase：
   - `harden-agy-runtime` 改 `agy-shell/src/server.ts`、健康面，与本 change 的 sink 装配同文件；建议它先合，本 change rebase。
   - `add-ge-credential-refresh`、`add-adapter-tool-simulation` 改 `assistant-adapter/src/index.ts`、`server/app.ts`、`executor/`、`protocol/`，与本 change 的 onLedger 接线、超时、403 修正同区域；建议两者先合，本 change 最后 rebase 这三处小改动，避免三个特性 change 反向 rebase 台账 sink 端口。
   - `add-seat-dispatch` 改 `seat-agent` 与 `deploy/k8s/seat-agent.yaml`；本 change 对 seat-agent 运行时代码零改动，只在其清单追加 env 键，冲突面小，可与该 change 协商顺序，清单互相 rebase。
   - `harden-egress-network` 改 `deploy/k8s/network-policies.yaml`；本 change 只追加 ingress 策略段并更新注释一览，若它先合，本 change rebase 其结构；若本 change 先合，egress change 负责 rebase。两边语义不冲突（ingress 追加 vs egress 成套模板）。
3. **推荐理由**：契约词表与 ingest 端点是所有生产端与调度聚合的共同依赖，先合可让并行 change 在各自分支直接消费稳定契约；生产接线改动小但装配面分散，放在特性 change 之后只需本 change 一侧承担 rebase 成本，避免底座端口反复变更引发多分支同步。若用户选择反向（本 change 整体先合），则三个活跃特性 change 合并前 MUST rebase 本 change 的 sink 与配置接口。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `seat-ledger`：新增批量事件接收与幂等、写入鉴权、生产客户端可靠性、错误分类一致、身份级额度核对、身份聚合分页、时间上限与保留期、结构化日志、两通道计量接线、adapter 口径与超时、纯单测闸门等行为需求。

契约层（`shared/contracts` 的错误分类词表、ingest 信封、通道二缺失用量标记、ledger-api.yaml 与 JSON Schema/数据工件、黄金向量）是本 change 的实现任务，但按立项指令**不在 `openspec/changes/complete-ledger-pipeline/specs/` 下新建 `platform-contracts` delta 目录**；契约变更以 tasks 组 1 约束执行（重新生成工件、过漂移测试与黄金向量双消费），若 apply 时发现已归档 `openspec/specs/platform-contracts/spec.md` 的 SHALL 文字必须实质修改（如台账局部错误码清单、通道二用量字段约束），MUST 在验证报告显式登记并在归档时同步规格，或拆出独立契约 change。

## Impact

- **代码范围（批准后）**：`shared/contracts/src`（错误分类、ingest 信封、缺失用量标记、指标登记）、`shared/ledger-client/src`（HTTP writer、校验、分类谓词导出）、`services/seat-ledger/src`（新增 `routes/ingest.ts` 或等效模块、`auth.ts`/`config.ts`/`app.ts`/`metrics.ts`/新增 retention、`routes/aggregate.ts`、`routes/attempts.ts`、`reconciliation/quota-diff.ts`、新迁移与 `test/unit/`）、`services/assistant-adapter/src`（index 装配、ledger sink、config、server/app.ts、protocol/openai-request.ts、errors.ts）、`services/agy-shell/src`（ledger-sink、server、config）、`services/seat-agent` 仅清单/env 透传验证。
- **部署范围**：`deploy/k8s/seat-ledger.yaml`、`assistant-adapter.yaml`、`seat-agent.yaml`、`network-policies.yaml`、`deploy/k8s/README.md` 占位符清单；本 change 只提交文件，不 apply。
- **数据与迁移**：新增一个前向迁移（received_at 索引；如契约方案需要服务端派生列也在同一迁移内，design D5 定案），不做破坏性列变更；保留期作业会删除超过保留窗口的台账流水，首次启用前 MUST 在九江确认保留天数。
- **契约与工件**：修改 contracts Zod 正本后 MUST 运行 `npm run gen:artifacts` 重新生成 `schemas/` 与 `data/`，补黄金向量并通过 TypeScript + ajv 双消费与漂移测试；`shared/contracts/openapi/ledger-api.yaml` 补 ingest 路径、分页响应与局部错误码说明。
- **验证边界**：本地以纯单测与 Fastify inject（fake pool/fake fetch）为主；真实 PostgreSQL 迁移、ingest 落库、聚合重算、保留删除、网络策略与九江端到端冒烟在 tasks 组 5 标 DEFERRED 九江，未经用户明确批准不烧额度、不操作集群。
- **风险**：writer 从 pg 直写改为 HTTP 后，seat-ledger 进程内仍保留 PG 写入类供 ingest 路由与聚合重算使用，两个导出面拆分不清会破坏 `server.ts` 现有 hung/close 接线；通道二缺失用量的契约形态若设计不当会被 strict schema 拒收；保留期与时间上限配置错误会导致查询 400 或数据过早删除。缓解措施见 design Risks。
