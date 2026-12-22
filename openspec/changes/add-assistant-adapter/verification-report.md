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

## Verification Evidence（验证证据）

### 单元测试

命令：在 `services/assistant-adapter/` 执行 `npm test`。
预期：全部用例通过、退出码 0。
实际结果：vitest v5.1.2 报告 Test Files 12 passed (12)、Tests 168 passed (168)，耗时 494ms，退出码 0。

12 个测试文件为：assist-executor（7 例）、config（5 例）、errors（21 例）、identity-selector（12 例）、ledger（12 例）、metrics（6 例）、protocol-openai-request（34 例）、redact（10 例）、redaction-e2e（3 例）、session-key（14 例）、sse-parse（20 例）、upstream-client（24 例）。

### 类型检查

命令：在 `services/assistant-adapter/` 执行 `npm run typecheck`（`tsc --noEmit`）。
预期：无错误输出、退出码 0。
实际结果：无输出，退出码 0。

### OpenSpec 校验

命令：在仓库根执行 `npx openspec validate add-assistant-adapter --strict`。
预期：输出 valid、退出码 0、无 strict 警告。
实际结果：输出 `Change 'add-assistant-adapter' is valid`，退出码 0，无警告。

### 提交范围

命令：`git log --oneline 4ffe70a..HEAD`。
预期：列出本阶段全部实现提交。
实际结果：共 10 个提交，覆盖 Tasks 1–10 的实现与测试。

```text
6499f9f test: 日志与错误响应脱敏端到端断言
7a18e94 feat: 通道一台账事件、LedgerSink 与查询指标
3fabdf9 feat: 执行编排的取消、断流与有限重试
2207925 feat: IdentitySelector 端口与单身份实现
aafe368 feat: 稳定会话键与 caller 隔离
c3d0306 feat: SSE 与非流式响应解析、OpenAI 分片转换
beeda7a feat: 上游客户端、Bearer 凭证头与错误分类
cab249a feat: OpenAI 请求校验与 streamAssist v1 请求构造
a976d21 feat: 内部错误分类与日志脱敏工具
c47ab0a feat: assistant-adapter 工程骨架与配置校验
```
