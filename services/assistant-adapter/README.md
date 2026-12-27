# assistant-adapter

Jupiter 坐席池化平台的 GE 通道服务：把 GE（Google Cloud Discovery Engine，下称 GE）的 streamAssist v1 对话端点转换为 OpenAI 兼容接口，供 New API 作为一条对话通道接入。请求先通过与 seat-router 同一套共享准入链（`shared/admission`：APIKey 鉴权、模型授权、来源 IP、RPM、并发租约），通过后由执行编排调用 GE 上游，逐事件转为 OpenAI 流式（SSE）或非流式响应。

术语（首次出现，后文直接使用）：

| 术语 | 一句话解释 |
| :--- | :--- |
| caller（接入方） | 一个 New API 实例在平台的登记记录，带唯一 `caller_id`、限额与模型授权 |
| 准入链 | 每个请求按序通过：鉴权（含来源 IP）→ 模型授权 → RPM → 并发租约，任一步拒绝即终止 |
| 身份 | 一个 GE assistant（环境变量 `GE_ASSISTANT_ID` 指定），本服务当前只配置一个 |
| 准入依赖 | control-plane PostgreSQL 与共享 Redis：caller/key 配置、限流与并发租约的事实源 |
| E6 | 实施计划里的「真实部署环境联调」阶段，当前未执行 |

## 单身份限制

本服务当前仅支持单身份部署。以下条目均以代码为准：

- 身份唯一：全服务只有一个身份，取环境变量 `GE_ASSISTANT_ID`（缺省 `default_assistant`，见 `src/config.ts`）。装配时它同时作为租约的 `identityId` 与 `scope`（`channel1:<assistantId>`，见 `src/index.ts`）。所有在途尝试共用同一身份，身份层面不设并发上限；请求级 RPM 与并发控制在准入链按 caller 配置执行，不由身份承担。
- `IdentitySelector` 是端口：只有 `select`/`release` 两个方法（`src/identity/types.ts`）。当前实现 `single-identity`（`src/identity/single-identity.ts`）不引入任何候选池或状态机，`select` 恒返回配置身份。
- 租约语义：每次 `select` 生成新租约，`attemptId` 形如 `att_<uuid>`，`internalSessionId` 形如 `ge-session-<uuid>` 占位、不做粘滞缓存；`release` 幂等，重复释放或未知 `attemptId` 均静默处理；已释放 `attemptId` 集合是进程内内存去重，容量上限 1000，满额按插入序 FIFO 淘汰，不落盘、多副本不共享。
- 无可用身份的对外行为：`GE_ASSISTANT_ID` 为空时每次尝试抛 `identity_unavailable`（可重试语义），HTTP 503，响应体为 OpenAI 兼容错误体且 `code` 恒为 `internal_error`（draft 码不出现在对外响应，见 `src/errors.ts`）；该失败不产生尝试、不记台账。
- GE 侧配额耗尽（上游 429）：分类为 `upstream_status_429`，执行编排不自动重试（429 不在输出开始前的重试范围，见 `src/executor/assist-executor.ts`）；对外 HTTP 502——上游原始状态只进指标与台账、不透传给调用方——`code` 同样恒为 `internal_error`。是否换身份重试由调度策略决定，本服务不做。
- caller 侧限额与准入依赖故障：RPM/并发超限 429（`caller_rpm_limit_exceeded` / `caller_concurrency_limit_exceeded`，带秒级 `Retry-After`）、准入依赖故障 503 fail closed（`admission_store_unavailable`），均由共享准入包产生。
- 日配额未实现：日池、`daily_cap` 与 `daily_quota_exhausted`（draft 码）不在本服务，本服务不会产生该错误。
- 不支持的请求参数：`tools`、`tool_choice`、`functions`、`response_format` 出现即按 `invalid_request` 拒绝（HTTP 400，消息点名参数，见 `src/protocol/openai-request.ts`）。agent 类客户端每次请求都带 `tools`，要让它们对话需设 `ADAPTER_DROP_UNSUPPORTED_PARAMS=true`：改为丢弃并照常处理，被丢弃的参数名列在响应头 `x-jupiter-dropped-params` 与访问日志。本服务不提供函数调用能力，这类客户端在该模型上用不了工具。

多身份调度属于调度域（scheduling change）职责，不在本服务实现。

## 回滚步骤

部署现状：本服务尚无部署件——`deploy/k8s/` 无 assistant-adapter 清单，服务目录无 Dockerfile，未做过真实部署（E6 现场联调是阶段一登记的遗留）。回滚按三块说明：

1. 服务本身：未部署即无需回滚；若临时部署过，删除对应部署对象（Deployment/Service 等）即完成回滚。服务进程无本地状态：准入数据在准入依赖（与 seat-router 管理面同一套 control-plane PostgreSQL 与 Redis），台账草稿只落 stdout 日志，删除部署不触碰这两类数据。
2. 控制台：本地开发把 `VITE_API_MODE` 设为 `mock` 即切回 mock 数据集（`web/console/src/api/client.ts`：`mock|live` 两值，缺省 mock）；通道页的 adapter 区块（健康、模型清单、版本信息）随 live 数据源消失自动回到占位显示。注意 k8s 的 web-console 镜像在构建期固化了 `VITE_API_MODE=live`（`deploy/k8s/web-console.yaml`），该环境下切回 mock 需以 `VITE_API_MODE=mock` 重新构建镜像。
3. 共享包抽取（`shared/admission` + seat-router shim 化）：等价抽取、行为零变化——seat-router 侧改为 re-export shim 或仅保留常量字面量（`src/health/routes.ts`、`src/errors.ts`、`src/correlation.ts`），运行时正本在共享包；一致性由 `shared/admission/test/sync-with-seat-router.test.ts` 钉住（任一侧漂移即红），并经 seat-router 全量回归（单测 176 例 + 集成 169 例）覆盖。若需整体回退代码，回退本 change（add-assistant-adapter）的提交区间即可，shim 化本身不改变 seat-router 的运行时语义。

## 外部验收状态（更新于 2026-12-24，4.2 实弹完成后）

已完成（证据见 `openspec/changes/add-assistant-adapter/verification-report.md`）：

- 4.1 集成测试：真实 Redis/PostgreSQL 下 14/14 通过（阶段二轮验证并登记）。
- 3.1–3.3：共享准入包抽取、adapter 准入装配、健康/模型/指标端点与优雅关闭，场景追踪全表通过。
- 4.2 真实 streamAssist 实弹查询（2026-12-24，用户批准后执行）：一次最小查询经完整链路打 webshop-ge-gosun 的 GE Standard 坐席（`lkaixin875@gmail.com`，引擎 `gemini-enterprise-17971526_1797152605642`、assistant `default_assistant`），HTTP 200 回复 `OK`，关联 ID `req_1effc1b9-a4d2-4370-a12e-58e949f76136`，台账 success、指标 +1；消耗 1 次 Assistant 查询。身份、项目、消耗与关联 ID 的完整证据见验证报告「4.2 实弹验证报告」一节。
- 控制台接线（4.3）：通道页 adapter 健康直连（匿名 `GET /health/ready`）；模型清单走独立 caller key 平面（`GET /v1/models`，`sk-seat-` 前缀 key，与管理 token 相互独立）；版本信息恒占位——adapter 的健康与模型端点都没有版本字段，页面不伪造；PAYG 状态等仅存在于演示数据集的字段，live 模式显示「—」。
- 4.4 门禁与场景追踪：typecheck（web/console 与 adapter 两侧）、两侧单元测试、`openspec validate add-assistant-adapter --strict` 全部通过（数字见验证报告「4.3/4.4 收尾轮」小节）。

未完成：

- E6 现场联调：未执行。
- k8s 部署：`deploy/k8s/` 尚无本服务清单；web-console 的 nginx 反代也未配 `/adapter` location，部署时一并补。
