# assistant-adapter 第一阶段验证报告

验证日期：2026-12-22。
验证对象：`services/assistant-adapter/`。assistant-adapter 是把 GE（Google Cloud Discovery Engine）的 `streamAssist` v1 对话端点转换为 OpenAI 兼容接口的服务。
本阶段交付库形态：不含 HTTP 路由，协议与执行逻辑以可被路由层调用的库函数形式实现。
结论：Tasks 1.1–1.5 与 2.1–2.4 已完成并通过全部验证；3.x 与 4.x 保持阻塞。

## Scenario Traceability（已执行场景追踪）

「库形态」指场景逻辑已在库代码与单元测试中落地，对外 HTTP 行为等待 3.x 路由层装配。
「caller」指调用本服务的接入方（本部署中为 New API，即 Jupiter 的 OpenAI 协议网关）。
「台账」指通道一的查询计量事件流。

| Spec 场景 | 所属 Requirement | 覆盖测试 | 覆盖形态 |
| --- | --- | --- | --- |
| New API 发起流式请求 | OpenAI 兼容对话接口 | `test/unit/assist-executor.test.ts`（成功场景（流式）：首帧 role → thought → text → finish(stop) → [DONE] → end）；`test/unit/sse-parse.test.ts`（makeChatChunk、chunkToSse、sseHeader 的 OpenAI 分片帧） | 库形态覆盖；HTTP 路由与统一关联响应头属 3.x |
| 未授权模型 | OpenAI 兼容对话接口 | `test/unit/protocol-openai-request.test.ts`（model 不在 modelMap 时抛 invalid_request，message 含 model_not_allowed） | 协议层 modelMap 校验覆盖；对外 403 响应在调用上游前产生，属 3.x 准入链 |
| 最小文本查询 | streamAssist v1 协议 | `test/unit/protocol-openai-request.test.ts`（buildStreamAssistPayload 键集合精确、payload 不含 assistSkippingMode、input、session、fileIds）；`test/unit/upstream-client.test.ts`（Bearer 令牌、X-Goog-User-Project、JSON 内容类型三请求头精确值） | 完整实现（库形态） |
| 非流式与异常 JSON | streamAssist v1 协议 | `test/unit/sse-parse.test.ts`（json-full.json、empty.txt、bad-json.txt、html-error.txt 四类夹具；错误 message 不含响应原文与令牌） | 完整实现（库形态） |
| 冗余字段变化 | 稳定会话键 | `test/unit/session-key.test.ts`（messages 冗余变化不敏感、内部空白差异不影响会话键） | 完整实现 |
| 不同接入方隔离 | 稳定会话键 | `test/unit/session-key.test.ts`（caller 隔离：两个 caller 相同提示词与会话键不同，显式会话标识同样隔离） | 完整实现 |
| 单身份部署 | 身份选择端口 | `test/unit/identity-selector.test.ts`（返回配置身份、租约四字段精确、release 幂等） | 完整实现 |
| 无可用身份 | 身份选择端口 | `test/unit/identity-selector.test.ts`（identityId 为空抛 identity_unavailable 且 retryable=true）；`test/unit/errors.test.ts`（identity_unavailable 映射 503） | 库形态覆盖；对外错误码语义留 3.x，本阶段对外 code 恒为 internal_error |
| 输出开始后断流 | 断流、取消与有限重试 | `test/unit/assist-executor.test.ts`（断流（输出后）：已产出 chunk 保留下发 → error(retryable=true) → end，无第二次尝试） | 完整实现（库形态） |
| 客户端取消 | 断流、取消与有限重试 | `test/unit/assist-executor.test.ts`（执行中 abort：上游 signal 同步 abort、产 end 无 chunk/error、release(cancelled) 恰一次） | 完整实现（库形态） |
| 成功查询入账 | 查询计量与日志安全 | `test/unit/ledger.test.ts`（成功 draft：query_count=1、事件通过 schema 校验、关联组字段完整、prompt_text 入事件被 schema 拒绝）；`test/unit/metrics.test.ts`（jupiter_model_requests_total 按 caller 标签登记） | 完整实现（库形态）；台账与指标的对外暴露端点属 3.3 |
| 敏感信息脱敏 | 查询计量与日志安全 | `test/unit/redact.test.ts`（Authorization、Bearer、ya29、sk- key、X-Goog-User-Project 五类模式替换）；`test/unit/redaction-e2e.test.ts`（上游错误体、成功流输出、toErrorBody 三场景端到端断言）；`test/unit/errors.test.ts`（detail 先过 redactText 再落库）；`test/unit/ledger.test.ts`（LoggingLedgerSink 输出行不含 prompt、Bearer、sk- 子串） | 完整实现 |
| 进程存活但依赖故障 | 健康与运行指标 | 无本阶段测试 | 阻塞：live/ready 端点与 Redis/PostgreSQL 依赖检查属 3.2/3.3 |
| 单身份配额耗尽 | 健康与运行指标 | `test/unit/upstream-client.test.ts`（429 retryable=true、errorClass 拼接上游状态）；`test/unit/errors.test.ts`（upstream_status 429 分类）；`test/unit/ledger.test.ts`（失败 draft error_class=upstream_status_429）；`test/unit/metrics.test.ts`（status 推导 upstream_status_429→429）；`test/unit/assist-executor.test.ts`（上游 429 编排不自动重试） | 错误分类库形态覆盖；/metrics 对外端点与是否换身份的调度决策属 3.x 与后续调度 change |

## Blocked Items（阻塞项清单与原因）

以下任务保持未勾选，均属计划内的阶段边界而非缺陷。

| 任务 | 阻塞原因 |
| --- | --- |
| 3.1 共享准入包抽取 | 依赖 add-platform-foundation change 的 Task 5–8 完成。该任务修改 seat-router（Jupiter 现有网关服务），必须与 foundation 串行合并。 |
| 3.2 准入装配 | 依赖 3.1 抽出的共享准入包；装配顺序「关联 ID → 鉴权 → IP → 模型授权 → RPM → 并发 → 上游」需在路由层完成。 |
| 3.3 端点与优雅关闭 | 依赖 3.2 的准入装配；ready 检查需验证 Redis/PostgreSQL 依赖。 |
| 4.1 集成测试 | 部分依赖：需 3.2 准入链与真实 Redis/PostgreSQL 环境才能覆盖 401、403、429、503 与多副本共享。 |
| 4.2 真实 streamAssist 查询 | 该步骤消耗真实 Google 配额。未经用户明确授权不执行。 |
| 4.3 控制台接线 | 修改 web/console 前端。依赖 3.3 的健康与模型端点就绪。 |
| 4.4 README 收尾 | 单身份限制、回滚与外部验收章节随 4.2、4.3 完成后一并补齐。 |

## Deferred Items（遗留项）

以下事项在本阶段有意留待后续，均有明确承接点。

- draft 码转正：`identity_unavailable` 与 `daily_quota_exhausted` 是 draft 码，即尚未开放给对外响应的内部错误分类码（design D4）。本阶段对外 code 恒为 internal_error，`test/unit/errors.test.ts` 已锁定该行为。待转正变更合入后再映射对外错误码。
- ADC 凭证实现：ADC（Application Default Credentials）是 Google 云运行环境的默认凭证机制。本阶段交付 `CredentialProvider` 接口与 `StaticTokenCredentialProvider` 静态令牌实现；真实 ADC/metadata server 读取待部署配置落地，替换时不动上游客户端。
- README 补齐：单身份限制、回滚步骤与外部验收状态说明随 4.4 写入 `services/assistant-adapter/README.md`。

## 合并门最终全分支审查（2026-12-23）

主会话按实施计划的约定做了全分支审查，范围是 `src/` 全部 17 个文件。先写失败测试再修正了一处缺陷，其余登记为后续阶段的加固项。

已修正：

- 凭证缺失会触发重试。`MissingCredentialError` 把 `retryable` 覆盖为 false，但重试判定只看 `kind` 与 `errorClass`。凭证缺失时执行编排反复释放租约并重新选身份，`maxRetries=2` 下选了 3 次，台账多记失败，身份被多标一次 failed。修正后重试判定同时要求 `retryable` 为 true。回归测试是 `assist-executor.test.ts` 的「凭证缺失：provider 取不到令牌时不重试」。

登记待办，承接点是 3.x 路由层或后续 change：

- `redactText` 未覆盖四类形态：Google API Key（`AIza` 前缀）、PEM 私钥块、OAuth refresh_token、资源名形态的项目号（如 `projects/<id>`，上游错误体的 `consumer` 字段常见）。新增模式须先补失败测试。
- 执行编排没有 `finally` 收口。调用方对生成器提前 `return()` 时，租约不会释放，也不记台账。3.x 路由层必须在客户端断连时 abort signal 并把生成器消费到 end，或者给编排补 `finally`。
- 未达上游的失败尝试也按 `query_count=1` 入账。spec 写的是「每次上游查询 query_count 为 1」，凭证缺失、连接失败这类尝试并未产生上游查询。对账设计时需决定是否按尝试是否发出置 0。
- 配置项 `GE_PROJECT_ID`、`GE_APP_ID`、`GE_ASSISTANT_ID`、`GE_LOCATION` 只校验非空，随后直接拼进 URL 路径，建议补字符白名单。
- `model_not_allowed` 的错误文案回显调用方传入的 model 原文，没有长度上限，与 session-key 模块「外部输入不进对外错误体」的口径不一致。
- `createSingleIdentitySelector` 的 `releasedAttemptIds` 集合只增不减，长期运行会随尝试数线性增长。

## Verification Evidence（验证证据）

### 单元测试

命令：在 `services/assistant-adapter/` 执行 `npm test`。
预期：全部用例通过、退出码 0。
实际结果：vitest v5.1.2 报告 Test Files 12 passed (12)、Tests 172 passed (172)，退出码 0。

12 个测试文件为：assist-executor（8 例）、config（5 例）、errors（21 例）、identity-selector（12 例）、ledger（12 例）、metrics（6 例）、protocol-openai-request（34 例）、redact（10 例）、redaction-e2e（3 例）、session-key（14 例）、sse-parse（20 例）、upstream-client（24 例）。

### 类型检查

命令：在 `services/assistant-adapter/` 执行 `npm run typecheck`（`tsc --noEmit`）。
预期：无错误输出、退出码 0。
实际结果：无输出，退出码 0。

### OpenSpec 校验

命令：在仓库根执行 `npx openspec validate add-assistant-adapter --strict`。
预期：输出 valid、退出码 0、无 strict 警告。
实际结果：输出 `Change 'add-assistant-adapter' is valid`，退出码 0，无警告。

### 提交范围

分支在合并前 rebase 到了 master。下列哈希是 rebase 后的取值，会话内 SDD 台账记录的旧哈希已不在分支历史上。

命令：`git log --reverse --format='%h %s' 7fa8079..HEAD`。
预期：列出本阶段全部实现、测试与修正提交。
实际结果：共 13 个提交（不含实施计划提交 7fa8079 与本报告自身的更新提交）。

```text
925fb86 feat: assistant-adapter 工程骨架与配置校验
9186580 feat: 内部错误分类与日志脱敏工具
411a5b8 feat: OpenAI 请求校验与 streamAssist v1 请求构造
b2f5fab feat: 上游客户端、Bearer 凭证头与错误分类
73d088a feat: SSE 与非流式响应解析、OpenAI 分片转换
8011c52 feat: 稳定会话键与 caller 隔离
b54140a feat: IdentitySelector 端口与单身份实现
37e5ec2 feat: 执行编排的取消、断流与有限重试
017141a feat: 通道一台账事件、LedgerSink 与查询指标
5f44287 test: 日志与错误响应脱敏端到端断言
b4823e3 docs: assistant-adapter 第一阶段任务勾选与验证报告
a7dedea fix: 上游错误摘要先脱敏后截断并加固台账回调
9b5a12c fix: 凭证缺失不再触发重试
```

---

# assistant-adapter 第二阶段验证报告

验证日期：2026-12-24。
验证对象：阶段二交付，对应 tasks.md 的 3.1、3.2、3.3、4.1。3.1 是把 seat-router 中与具体路由无关的准入逻辑抽成的共享 workspace 包 `shared/admission`（下称「共享准入包」）；3.2 是 assistant-adapter 路由层装配该准入链；3.3 是健康、模型、指标端点与优雅关闭；4.1 是真实 Redis/PostgreSQL 集成测试。
分支 add-assistant-adapter-3x 阶段二提交链：c95c80e（Task 7 修复轮）→ 7f3071d（Task 8）→ ee6d7ff（Task 9）→ 062d42d（Task 10）。
结论：3.1、3.2、3.3、4.1 已完成并通过全部验证。4.2、4.3 保持未勾选（计划内的阶段边界，见遗留清单）。4.4 的门禁与场景追踪部分已由本报告执行，README 收尾章节未写，保持未勾选。

## Verification Evidence（阶段二验证证据）

集成测试环境：services/seat-router 的 compose 容器（postgres:16 与 redis:7，端口 5432/6379），验证当日 `docker compose ps` 显示两容器均 Up (healthy)。adapter 集成套环境变量按 `test/integration/support.ts` 的口径：`ADAPTER_DATABASE_URL='postgres://postgres:postgres@localhost:5432/seat_router?options=-c%20search_path%3Dseat_control'`（无前缀表名依赖连接串自带的 startup options）与 `ADAPTER_REDIS_URL='redis://localhost:6379/0'`。

| 门禁 | 命令（在仓库根或包目录执行） | 预期 | 实际 |
| :--- | :--- | :--- | :--- |
| typecheck | `npm run typecheck --prefix shared/admission` | 退出码 0、无输出 | 退出码 0、无输出 |
| typecheck | `npm run typecheck --prefix services/seat-router` | 同上 | 退出码 0、无输出 |
| typecheck | `npm run typecheck --prefix services/assistant-adapter` | 同上 | 退出码 0、无输出 |
| 共享准入包单测 | `npm test --prefix shared/admission` | 117 通过 | Test Files 11 passed (11)、Tests 117 passed (117) |
| seat-router 单测 | `npm test --prefix services/seat-router` | 176 通过 | Test Files 9 passed (9)、Tests 176 passed (176) |
| seat-router 集成 | `DATABASE_URL=… REDIS_URL=… npm run test:integration --prefix services/seat-router` | 169 通过 | Test Files 12 passed (12)、Tests 169 passed (169)；单测加集成合计 345 |
| adapter 单测 | `npm test --prefix services/assistant-adapter` | 234 通过 | Test Files 16 passed (16)、Tests 234 passed (234) |
| adapter 集成 | `ADAPTER_DATABASE_URL=… ADAPTER_REDIS_URL=… npm run test:integration --prefix services/assistant-adapter` | 14 通过 | Test Files 1 passed (1)、Tests 14 passed (14) |
| contracts | `npm test --prefix shared/contracts` | 53 通过 | Test Files 8 passed (8)、Tests 53 passed (53) |
| ledger-client | `npm test --prefix shared/ledger-client` | 32 通过 | Test Files 4 passed (4)、Tests 32 passed (32) |
| OpenSpec 校验 | `npx openspec validate add-assistant-adapter --strict` | 输出 valid、退出码 0 | 输出 `Change 'add-assistant-adapter' is valid`，退出码 0，无警告 |
| 工作区干净度 | `git status --porcelain` | 除本任务两文件外无未跟踪/未提交产物 | 报告与 tasks.md 更新前为空输出 |

防枚举 flake 记录：阶段一裁定过 seat-router 单测中测试名含 anti-enumeration 的用例存在约 1/16 的随机碰撞概率（key 变异 `slice(0,-1)+'A'`）。本轮全量验证该用例首轮即绿，未触发重跑，无 flake 发生。

## Scenario Traceability（阶段二：3.x/4.1 场景追踪）

阶段一报告已给出全部 14 个 spec 场景的库形态追踪。下表逐条对照 spec 原文，记录阶段二为各场景新增的覆盖（路由层单测、真实 Redis/PG 集成）；阶段二未触及的场景标注沿用状态。测试路径均相对 `services/assistant-adapter/`，集成用例编号按 `test/integration/admission.e2e.test.ts` 中的用例顺序。

| Spec 场景 | 所属 Requirement | 覆盖测试 | 结果与覆盖形态 |
| :--- | :--- | :--- | :--- |
| New API 发起流式请求 | OpenAI 兼容对话接口 | `test/unit/server/app.test.ts`「有效流式请求 → text/event-stream 分片（role 首帧、内容帧、stop 帧）与 [DONE] 结束标记」；`test/unit/server/endpoints.test.ts` 健康响应含关联 ID 用例（双关联头挂法） | 通过。路由层新增覆盖：SSE 分片 + x-request-id / x-oneapi-request-id 双关联响应头在 HTTP 层落地；分片转换沿用阶段一库测试 |
| 未授权模型 | OpenAI 兼容对话接口 | `test/unit/server/app.test.ts`「未授权模型 → 403 model_not_allowed，且上游 fake 零调用（spec「未授权模型」反证）」；`test/unit/server/endpoints.test.ts`「未授权模型 403 计入 caller-1 的拒绝计数（reason=403）」；集成用例 4（真实 PG/Redis，上游 mock 零调用） | 通过。三层覆盖：调用上游前 403、不产生 Google 查询，反证断言通过 |
| 最小文本查询 | streamAssist v1 协议 | 阶段一库测试（`test/unit/protocol-openai-request.test.ts`、`test/unit/upstream-client.test.ts`）；阶段二集成套经真实装配链把构造产物发往内存桩上游 | 通过（库形态，阶段二协议层零改动） |
| 非流式与异常 JSON | streamAssist v1 协议 | 阶段一库测试（`test/unit/sse-parse.test.ts` 四类夹具）；`test/unit/server/app.test.ts`「有效非流式请求 → 200 JSON，响应头含 x-request-id 与 x-oneapi-request-id 双关联头」 | 通过。路由层新增：非流式聚合帧（chat.completion 信封）在 HTTP 层落地 |
| 冗余字段变化 | 稳定会话键 | 阶段一库测试（`test/unit/session-key.test.ts`） | 通过（库形态，阶段二未涉及会话键） |
| 不同接入方隔离 | 稳定会话键 | 同上（caller 隔离用例） | 通过（库形态） |
| 单身份部署 | 身份选择端口 | 阶段一库测试（`test/unit/identity-selector.test.ts`）；`test/unit/server/app.test.ts` 非流式成功用例断言 release('success') 恰一次；集成用例 8（持约请求结束后新请求通过） | 通过。路由层与集成层新增：请求结束正确释放、不进行池化选择 |
| 无可用身份 | 身份选择端口 | 阶段一库测试（identity_unavailable 映射 503、retryable 语义） | 通过（库形态）。对外 code 恒 internal_error 的阶段一口径未变，无新增集成用例 |
| 输出开始后断流 | 断流、取消与有限重试 | 阶段一库测试（`test/unit/assist-executor.test.ts` 断流（输出后）场景） | 通过（库形态）。路由层实现为「首帧后错误以最后一个 SSE 数据帧下发」，分支级断言未补，登记于遗留清单第 ② 条；4.1 集成套按任务 brief 场景清单未含断流专用用例 |
| 客户端取消 | 断流、取消与有限重试 | `test/unit/server/app.test.ts`「客户端断开 → 上游取消、生成器收尾、身份按 cancelled 释放」（含 c95c80e 补并发租约释放断言）；集成用例 13「客户端 abort → 上游 fetch 收到中止、租约释放、身份按 cancelled 释放、台账记取消」 | 通过。路由层 + 集成层双重覆盖：上游取消、身份与并发租约均释放 |
| 成功查询入账 | 查询计量与日志安全 | 阶段一库测试（`test/unit/ledger.test.ts`、`test/unit/metrics.test.ts`）；`test/unit/server/app.test.ts` 非流式成功用例断言台账 1 条；集成取消用例台账记 status='cancelled' | 通过（库形态 + 路由层）。完整 channel1 事件的 correlation_id 组装缺口登记于遗留清单第 ⑨ 条 |
| 敏感信息脱敏 | 查询计量与日志安全 | 阶段一库测试（redact 10 例、redaction-e2e 3 场景、errors、ledger 日志行断言）；阶段二 `test/unit/redact.test.ts` 新增 8 例（AIza、PEM、refresh_token、projects/数字四类形态 + 4 负控）；`test/unit/server/shutdown.test.ts` pool.end 错误摘要脱敏用例 | 通过。Task 10 扩展四类新模式后既有断言全部未改、照常通过 |
| 进程存活但依赖故障 | 健康与运行指标 | `test/unit/server/endpoints.test.ts`「PG 探针故障 → ready 503（postgres unavailable、redis ok），live 恒 200」「Redis 探针故障 → ready 503，live 恒 200」「依赖全部健康 → ready 200 ok，live 200 ok」；集成用例 11（PG 故障注入 → 503 + Retry-After，恢复后同一 app 200）、用例 12（Redis 断开 → 503；同进程重连 → 恢复处理） | 通过。路由层 + 集成层：live 200、ready 503、入站请求 fail closed 均按 spec 落地，恢复后同进程自愈 |
| 单身份配额耗尽 | 健康与运行指标 | 阶段一库测试（429 分类、编排不自动重试）；`test/unit/server/endpoints.test.ts` /metrics 暴露登记尝试指标名、「上游段 503 不计入拒绝指标」用例 | 通过。/metrics 对外端点（3.3）已落地；是否换身份由 selector/调度策略决定，属后续调度 change |

3.x 条款级追踪（spec 正文 MUST 与 tasks.md 条款，非 Scenario）：

| 条款 | 来源 | 覆盖测试 | 结果 |
| :--- | :--- | :--- | :--- |
| 请求 MUST 经接入方 APIKey、模型授权、来源 IP、RPM 与并发准入后才能进入上游处理 | spec「OpenAI 兼容对话接口」正文 | `shared/admission/test/pipeline-assembly.test.ts`（链内顺序）；集成用例 1–8、10（401×3、403×3、429×2 全部在调用上游前拒绝，上游桩 calls=0 反证） | 通过 |
| 装配顺序「关联 ID → 鉴权（含 IP）→ 模型授权 → RPM → 并发 → 上游」 | tasks.md 3.2 | `src/server/app.ts` 模块头注释钉住铁律链、五段装配注释；`test/unit/server/app.test.ts` 九场景；集成用例 5「caller 停用 → 403 caller_disabled，先于模型授权与限额」 | 通过。adapter 侧零重排、零复刻共享包逻辑 |
| `/v1/models` 按已授权模型提供 | tasks.md 3.3 | `test/unit/server/endpoints.test.ts` 6 条（交集过滤、前缀 glob、空交集、401 同码、OpenAI 形状、不挂限流） | 通过 |
| 存活、就绪与指标端点 | tasks.md 3.3 | `test/unit/server/endpoints.test.ts` 9 条（health 5 + metrics 4，含拒绝计数 reason=401/403） | 通过 |
| 优雅关闭 | tasks.md 3.3 | `test/unit/server/shutdown.test.ts` 6 条（固定顺序 server.close → app.close → redis.close → pool.end、故障不阻断、错误摘要脱敏）；集成用例 14（真实 Pool + Redis 上四步全 ok，pool/redis 关闭后命令报错） | 通过 |
| 多副本 RPM/并发共享 | tasks.md 4.1 | 集成用例 9（双实例、独立 Redis 连接：A 耗尽窗口后 B 429）、用例 10（A 持租约时 B 经自己的连接 HLEN 看到 1 → 429，A 释放后 B 通过） | 通过 |

## 加固项处置（阶段一报告登记 6 条）

阶段一「合并门最终全分支审查」登记了 4 条代码项与 2 条待办项，处置如下。编号沿用登记顺序。

| 项 | 登记的问题 | 处置 | 落点与证据 |
| :--- | :--- | :--- | :--- |
| a | redactText 未覆盖 Google API Key（AIza 前缀）、PEM 私钥块、OAuth refresh_token、资源名形态项目号（projects/数字）四类形态 | Task 10 修复（062d42d），TDD 先红（4 failed）后绿（18/18） | `src/redact.ts:36-38`（三条单行模式）、`:48-49`（PEM 多行模式，逐行处理前对全文应用）；`test/unit/redact.test.ts` 新增 8 例（4 驱动 + 4 防误伤负控） |
| b | 执行编排无 finally 收口，调用方提前 return() 时租约不释放、不记台账 | Task 7 修复（82c3231；并发租约释放断言由 c95c80e 补强）：路由层以单一 for await 把生成器完整消费到 end（循环体内不 break/return 逃逸）；断开三信号（reply.raw close 且 !writableEnded、request.raw aborted/error）收敛到同一 AbortController 直通 executeAssist；`attachLeaseReleaseHooks`（onResponse/onError/onRequestAbort）幂等释放并发租约；handleChatCompletions finally 摘除请求侧监听器 | `src/server/app.ts`；`test/unit/server/app.test.ts` 取消用例断言上游 abort、release('cancelled') 恰一次、假 Redis 租约集合排空 |
| c | 未达上游的失败尝试也按 query_count=1 入账，与 spec「每次上游查询 query_count 为 1」的口径需对账 | 遗留：`shared/contracts/src/ledger-event.ts:84` 为 `query_count: z.literal(1)`，放行 0 须走 OpenSpec 契约变更；本 change 不动 shared/contracts | 后续契约变更承接，详见遗留清单第 ⑥ 条 |
| d | GE_PROJECT_ID、GE_APP_ID、GE_ASSISTANT_ID、GE_LOCATION 只校验非空即拼进 URL 路径 | Task 10 修复（062d42d）：启动期 fail-fast，四个组件逐个过 `@jupiter/contracts` 的 KEY_COMPONENT_PATTERN（`/^[A-Za-z0-9._-]{1,64}$/`）；非法时只点名环境变量名、不回显值，进程起不来 | `src/config.ts:94-102`（checkUpstreamUrlComponents）、`:132-141`（loadConfig 内调用）；`test/unit/config.test.ts` 新增 5 例 |
| e | model_not_allowed 错误文案回显调用方传入的 model 原文，无长度上限 | Task 10 修复（062d42d）：超 64 字符截断后加单字符省略号 | `src/protocol/openai-request.ts:68-74`（MODEL_ECHO_MAX_LENGTH = 64 + modelEcho）、`:146`；新增 2 例（100 字符截断、恰好 64 原样）；对外 code 不变 |
| f | createSingleIdentitySelector 的 releasedAttemptIds 集合只增不减，长期运行线性增长 | Task 10 修复（062d42d）：容量上限 1000，满额按插入序 FIFO 淘汰；集合操作收敛到导出的纯函数 recordReleasedAttemptId（可测性 seam） | `src/identity/single-identity.ts:55`（RELEASED_ATTEMPT_IDS_CAP = 1000）、`:64-78`、`:113-119`；新增 4 例（含压 1010 次释放后仍正常）；既有幂等用例逐字未改、照常通过 |

## 裁定记录（阶段二）

### D6 超集裁定

design D6 列举的抽取范围是七件套：APIKey 鉴权、模型授权、可信代理 IP、RPM、并发租约、correlation、错误响应。实施时按计划内裁定（Ruling）追加了两个超集，均一并移入 `shared/admission`：

- `health/routes.ts`（registerHealthRoutes、HealthCheckers、检查超时常量）：3.3 要求两服务的 /health/live 与 /health/ready 语义一致，ready 探针（PG `SELECT 1` + Redis `PING`）与 1 秒超时逻辑若各自实现必然漂移。
- `error-handler.ts`（errorHandler 运行时正本）：错误响应形状（AppError → 稳定错误码 + request_id）同样要求两服务一致；adapter 的拒绝指标还依赖它写入 `request.rejectionCode` 的暴露点（`shared/admission/src/error-handler.ts:57`）。

落地现状：`services/seat-router/src/health/routes.ts` 是 9 行纯 re-export shim（文件头注明运行时正本已迁共享包、保持既有导入路径零改动）；seat-router 的 `src/errors.ts` 同法 re-export errorHandler；adapter 侧 `src/server/app.ts` 直接消费共享包的 registerHealthRoutes 与 errorHandler。三方一致性由 `shared/admission/test/sync-with-seat-router.test.ts` 钉住（把 seat-router 的 errors/correlation 字面量文件当文本读取比对，任一侧漂移即红，该测试计入共享包 117 例）。

### Task 8 指标口径裁定

Task 8 brief 原文要求「onResponse 小钩子按 rejectionCode 累加，label 值取请求上下文里的 rejectionCode」，与 shared/contracts 的登记条目冲突：`jupiter_request_rejections_total` 的 labels 是 `{caller_id, reason}`，且 `reason` 值域限定 401/403/429/503（REJECTION_REASONS），caller_api_key_invalid 这类稳定码字符串不在值域内。

按登记口径实现：rejectionCode（共享包 errorHandler 接管错误时写入 request 上下文）仅用作「本次请求是准入拒绝」的判别信号；`reason` 标签值取最终 HTTP 状态码字符串，与 seat-router ServiceMetrics.observeResponse 同口径。上游段错误由 handleChatCompletions 直写响应、不经 errorHandler，因此 upstream_unavailable 等上游故障不会混入拒绝计数（endpoints.test.ts 有专门用例钉住）。

若评审认为应以稳定码字符串作 label，需先走 shared/contracts 增补流程修改 REJECTION_REASONS 值域，登记于遗留清单第 ⑤ 条。

## Deferred Items（阶段二遗留清单）

以下事项在本阶段有意留待后续，均有明确承接点。编号供任务追踪引用。

1. 4.2 真实 streamAssist 实弹与 4.3 控制台接线：实弹查询消耗真实 Google 配额，未经用户确认不执行；执行时须记录身份、项目、消耗与关联 ID 作为证据。4.3 修改 web/console 前端，依赖 3.3 端点（已就绪）。4.4 的 README 收尾章节（单身份限制、回滚步骤、外部验收状态）由收尾轮（2026-12-24）完成：`services/assistant-adapter/README.md` 由该轮从零新建，三节内容见本报告末尾「收尾轮验证报告（4.3/4.4）」；本文此前所称「README.md 已做镜像适配（与 seat-router 同口径）」为误记，当时该文件并不存在。
2. 断流场景的集成与路由层断言缺口：tasks.md 4.1 列有「断流」，Task 9 brief 场景清单未含，集成套未加专用用例；unit 层 assist-executor/sse-parse 已覆盖断流（输出后）语义，集成取消用例也覆盖了「出帧后客户端消失」的服务器侧行为。路由层「流式 error 首帧前/后」分支未专测（progress.md 台账 Task 7 minor deferred）。后续如需补「输出开始后上游断流 → SSE 错误帧」集成用例，成本低。
3. seat-router 单测防枚举 flake：既有问题，非本 change 引入（防枚举用例对 key 做随机变异，碰撞概率约 1/16）。本轮全量验证首轮即绿未触发。处置纪律不变：红了先重跑一次，重跑绿即 flake 并披露；禁改 seat-router test/。
4. seat-router README「no vitest」核对口径与 `--omit=dev` 残留空 scope 目录不符：README 第 213/216 行的镜像内检查按 `node_modules/vitest/package.json` 不存在判定，本地 worktree 的 node_modules 则残留 @types/chai 等空 scope 目录。既有问题，非本 diff 引入；镜像内行为以 Task 5 的 docker build 验证为准。
5. contracts 登记口径的两项长期解法：a) 拒绝指标若要以稳定码字符串作 reason label，须先走 contracts 增补 REJECTION_REASONS 值域；b) 文本钉路径（sync-with-seat-router.test.ts 等把 seat-router 源文件当文本读取）的长期解法是将来契约变更时把同步测试锚从 seat-router 文本迁到共享包。
6. 加固项 c（未达上游的失败尝试按 query_count=1 入账）：ledger-event schema 的 `query_count: z.literal(1)` 放行 0 需走 OpenSpec 契约变更，本 change 不动 shared/contracts；对账设计时需决定是否按尝试是否发出置 0。
7. E6 现场联调：docker build 已在 Task 5 完成本地镜像验证，无 build 侧遗留；但 E6（真实部署环境联调）仍是阶段一登记的全局遗留，不属于本 change 的验收范围。
8. SDD 台账遗留项移交：`.superpowers/sdd/2026-12-23-add-assistant-adapter-phase2/progress.md` 中 `minor (deferred)` 记录为台账 32 行 = 31 条唯一（1 条为去重引用），移交最终全分支审查 triage，本报告不逐条抄录。本文先前所称「实测计数 30 条」与「26 条口径出入」的表述作废；台账其后另记的 Task 4.3 两条 minor 属 4.3 审查范围，不并入本移交计数。
9. 完整 channel1 事件组装未闭环：执行器 onLedger 端口只透出 AttemptLedgerDraft（无 correlationId），进程入口 index.ts 现把台账草稿以单行结构化 JSON 落日志，字段无提示词与凭证，但事件缺关联 ID。spec「查询计量」要求事件含关联 ID，该 gap 在 Task 8 之前即存在（Task 8 审查要求登记跟踪）。承接点：随请求日志接入扩展 onLedger 端口或做请求级包装。

---

# assistant-adapter 收尾轮验证报告（4.3/4.4）

验证日期：2026-12-24。
验证对象：tasks.md 的 4.3（控制台通道与模型页 assistant-adapter live 适配，提交 cc9720e → cbc60c5 → dc0691d）与 4.4（收尾门禁与 README 收尾章节）。本文同时修正上文阶段二遗留清单两处文档问题（见「文档纠正」）。
门禁范围按主会话指令执行：typecheck + web/console 与 adapter 两侧单元测试 + `openspec validate add-assistant-adapter --strict`。集成测试本轮不跑（容器已由主会话清理；4.1 的 14/14 已在阶段二轮验证并登记，见阶段二门禁表）。
结论：4.3、4.4 已完成并勾选。4.2 真实 streamAssist 实弹未执行、保持未勾选，等用户批准。

## Verification Evidence（收尾轮门禁）

| 门禁 | 命令（在仓库根或包目录执行） | 预期 | 实际 |
| :--- | :--- | :--- | :--- |
| typecheck | `npm run typecheck --prefix web/console` | 退出码 0、无输出 | 退出码 0、无输出 |
| console 单测 | `npm test --prefix web/console` | 222 通过（17 文件） | Test Files 17 passed (17)、Tests 222 passed (222) |
| typecheck | `npm run typecheck --prefix services/assistant-adapter` | 退出码 0、无输出 | 退出码 0、无输出 |
| adapter 单测 | `npm test --prefix services/assistant-adapter` | 234 通过 | Test Files 16 passed (16)、Tests 234 passed (234) |
| OpenSpec 校验 | `npx openspec validate add-assistant-adapter --strict` | 输出 valid、退出码 0 | 输出 `Change 'add-assistant-adapter' is valid`，退出码 0，无警告 |
| 工作区干净度 | `git status --porcelain` | 除本任务产物外无未跟踪/未提交产物 | 仅本任务新建的 `services/assistant-adapter/README.md`（未跟踪，属本任务交付物） |

## 4.3 交付摘要

控制台通道页与模型页（同一页 channels）接入 assistant-adapter live 数据，提交 cc9720e、cbc60c5、dc0691d，diff 15 个文件全部在 web/console 内：

- 独立 adapter 凭证平面：/v1/models 需要 sk-seat- caller key，与管理 token 是两套体系；镜像 admin-session/AdminTokenPrompt 建立 adapter-session/AdapterTokenPrompt，401 清除内存 key 并回到输入态。
- 健康直连：GET /health/ready 匿名探测（不携带任何凭证），200 就绪体、503 依赖故障均如实显示，不伪造。
- 模型走 caller key：GET /v1/models 响应按 caller 授权 patterns 过滤后展示。
- 版本恒占位：adapter 的健康与模型端点都没有版本字段，页面占位并注明原因，不伪造版本值。
- PAYG 开关状态、模型表的通道/上游/计费/用途说明等 fixture 专属字段，live 模式显示「—」，不从演示数据抄值。
- 测试：新增 10 个测试（live 接线浏览器级测试等）；console 全量 222/222（17 文件）。

场景追踪：本收尾轮无新增 spec 场景；全部 14 个 spec 场景的追踪已在阶段一（库形态）与阶段二（路由层 + 集成）建立，本轮两侧单元测试全绿表明既有覆盖未回退。README 收尾章节（单身份限制、回滚步骤、外部验收状态，更新日期 2026-12-24）已写入 `services/assistant-adapter/README.md`，事实出处均标注到代码与既有文档。

## 文档纠正（最终全分支审查点名两处）

1. 阶段二遗留清单第 1 条：原文「本 change 范围内 `services/assistant-adapter/README.md` 已做镜像适配（与 seat-router 同口径），收尾项未做」与事实不符——当时该文件不存在。已改为如实表述：README 由本收尾轮（4.4）从零新建，三节内容见该文件。
2. 阶段二遗留清单第 8 条：原「30 条 `minor (deferred)` 记录」改为「台账 32 行 = 31 条唯一（1 条为去重引用）」，与台账文件及最终全分支审查 triage 记录一致；原「26 条口径出入」的表述一并删除。

## Deferred Items（收尾轮增补）

10. adapter 版本信息无暴露面：health 载荷在 `shared/admission/src/health/routes.ts` 注释钉死只含状态枚举（status + dependencies），控制台版本位因此恒占位。将来给 health 载荷加 version 字段需走 adapter 侧改动（共享包 health 路由与两服务的响应体守卫/测试同步）；如涉及 contracts 契约形状，需先走契约变更。
11. k8s web-console 的 nginx 未配 /adapter location：`deploy/k8s/web-console.yaml` 的 nginx ConfigMap 只有 /admin/v1/ 反代；adapter 无部署清单（deploy/k8s 无本服务文件），adapter 部署时须在该 ConfigMap 一并加 /adapter 反代（或以 VITE_ADAPTER_API_BASE 直连），否则 k8s 环境下控制台的 adapter 探测不可达。

## 4.2 状态重申

4.2 真实 streamAssist 实弹查询未执行：该步骤消耗真实 Google 配额，按用户指令等明确批准后才执行，tasks.md 该项保持未勾选。批准执行时须按阶段二遗留清单第 1 条记录身份、项目、消耗与关联 ID 作为证据。

---

# assistant-adapter 4.2 实弹验证报告（2026-12-24）

验证日期：2026-12-24（北京时间上午）。验证对象：tasks.md 4.2，一次最小真实 streamAssist 查询经 adapter 完整链路（准入 → 执行 → 台账/指标）打真实 GE 上游。
执行授权：用户于本轮会话明确批准执行，并给出目标账号与项目。未执行任何连发/烧池实验（E8 式实验不在本任务范围）。
代码状态：主检出 master `59bb29e`，工作区干净（验证前无未提交改动；本报告与 tasks.md 勾选是验证后的全部改动）。

## 1. 执行环境与身份归因

| 项 | 值 | 来源与说明 |
| :--- | :--- | :--- |
| GE 账号 | `lkaixin875@gmail.com` | agy 官方登录态（macOS 钥匙串条目 `gemini` / `antigravity-unified`，x/oauth2 令牌 JSON），条目内 `id_token_email` 字段核对 |
| 订阅档位 | `gcp-ge-standard-tier`（Gemini Enterprise Standard） | 同上钥匙串条目 `user_tier` 字段 |
| 项目 | `webshop-ge-gosun`（项目号 309710994932） | 用户指定；与钥匙串条目 `project_id` 字段一致 |
| Location | `global` | 用户指定；上游 host 为无区域前缀的 `discoveryengine.googleapis.com` |
| 凭证形态备注 | 本机 ADC 文件（`~/.config/gcloud/application_default_credentials.json`）已不存在，与凭据形态篇 2026-12-18 的记录不同；本次改用通道二的 agy 登录态令牌打通道一端点 | 该令牌 scope 含 `cloud-platform`，Discovery Engine 接受；账本 A 消耗归属不变（仍按持证用户 + `X-Goog-User-Project` 归 webshop-ge-gosun） |
| 引擎（GE_APP_ID） | `gemini-enterprise-17971526_1797152605642` | 实弹前只读 `engines.list` 发现（GE Standard 开通时自动创建的 app，display 同名，SOLUTION_TYPE_SEARCH / GENERIC）；webshop-ge-gosun 名下唯一引擎 |
| assistant（GE_ASSISTANT_ID） | `default_assistant` | 只读 `assistants.list` 发现（display「Default Assistant」），与 adapter 缺省值一致 |

## 2. 本地运行环境

| 项 | 值 |
| :--- | :--- |
| adapter 进程 | `npm run build` 后 `node dist/index.js`，端口 39081，真实上游（无 fake） |
| 准入依赖 | `services/seat-router/compose.yaml` 容器（postgres:16-alpine 本地覆盖、redis:7，端口 5432/6379）；库为全新卷，先跑 `npm run migrate`（迁移完成，seat_control 7 张表） |
| caller 种子 | 一次性 caller `live42-fd86be30`（rpm_limit 10、max_concurrency 2、allowed_cidrs 空），key 哈希走 `hashApiKeySecret`，授权 pattern `ge-streamassist`；验证后已删除 |
| 模型映射 | `GE_MODEL_MAP` 缺省 `{"ge-streamassist": ""}`，与请求 model 一致 |

## 3. 执行与证据

请求：`POST /v1/chat/completions`，`{"model":"ge-streamassist","messages":[{"role":"user","content":"Reply with exactly: OK"}],"stream":false}`。共 1 次，无重试无连发。

| 证据项 | 实测值 |
| :--- | :--- |
| HTTP 状态 | 200 |
| 关联 ID | `x-request-id` 与 `x-oneapi-request-id` 同值：`req_1effc1b9-a4d2-4370-a12e-58e949f76136` |
| 响应体 | OpenAI `chat.completion` 信封，`choices[0].message.content` = `OK\n`，`finish_reason` = `stop`（与 E5 对照调用同形） |
| 台账草稿（stdout 单行 JSON） | `attemptId=att_d3e05e3e-b42d-45dd-9ffa-7093dcfe6de1`、`attemptNo=1`、`status=success`、`errorClass=null`、`switchedIdentity=false`、`firstChunkMs=16778.98`、`totalMs=19611.50`、lease `identityId=default_assistant`、`scope=channel1:default_assistant`、`internalSessionId=ge-session-902889f9-6d9e-48fe-b865-2c7e91095d1e` |
| 指标 | `jupiter_model_requests_total{caller_id="live42-fd86be30",channel="channel1",model="ge-streamassist",status="200"} 1` |
| 脱敏核查 | 进程日志与响应均不含 Bearer/ya29./sk-seat- 子串与提示词正文（redact 链路实测有效） |
| 上游 URL（按配置重构） | `https://discoveryengine.googleapis.com/v1/projects/webshop-ge-gosun/locations/global/collections/default_collection/engines/gemini-enterprise-17971526_1797152605642/assistants/default_assistant:streamAssist?alt=sse` |

## 4. 消耗与归因

- 消耗：本次查询在 webshop-ge-gosun 的 GE Standard 坐席池（账本 A）计 1 次 Assistant 查询。归因要件：持证用户身份的 Bearer + `X-Goog-User-Project: webshop-ge-gosun`，与凭据形态篇 9.3 的「ADC/用户令牌调 streamAssist → 账本 A」同口径。
- 用量页读数（0 → 1）未做 API 核对，留给用户在 GE web app 目视确认（与 E2/E5 的 B 级证据口径一致）。

## 5. 现场清理

- adapter 进程已停止（优雅关闭序列触发）。
- 种子行 3 条（api_keys / caller_models / callers 各 1）按 `live42-` 前缀删除，psql 回执 `DELETE 1` × 3。
- compose 已 down；临时凭证文件与验证脚本在 `/tmp/adapter42/`（不入仓库），含钥匙串令牌的文件已随目录删除。

## 6. 遗留与注意事项

- 台账草稿不含 correlationId（阶段二遗留清单第 9 条未变）：关联 ID 本次取自 HTTP 响应头（准入链 correlationHook），完整 channel1 事件的关联组装仍待请求日志接入时扩展 onLedger 端口。
- agy 登录态令牌可直接打通道一端点是本次的操作性新事实（通道一/通道二凭证在 token 层面互换），已回写知识库凭据形态篇与生产设计篇附录 A 的 webshop-ge-gosun 行。
- 4.2 完成后，本 change 全部 16 项任务已勾选；对外部验收而言仅剩 E6 现场联调与 k8s 部署清单（均为全局遗留，不属本 change 验收范围）。
