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
- 不支持的请求参数：`tools`、`tool_choice`、`functions`、`response_format` 出现即按 `invalid_request` 拒绝（HTTP 400，消息点名参数，见 `src/protocol/openai-request.ts`）。agent 类客户端每次请求都带 `tools`，要让它们对话需设 `ADAPTER_DROP_UNSUPPORTED_PARAMS=true`：改为丢弃并照常处理，被丢弃的参数名列在响应头 `x-jupiter-dropped-params` 与访问日志。工具调用模拟开启且 caller 命中灰度名单时，`tools`/`tool_choice` 改由模拟器消费，不再进入拒绝/丢弃清单（见下节）；`functions`/`response_format` 行为不变。

多身份调度属于调度域（scheduling change）职责，不在本服务实现。

## 工具调用模拟（add-adapter-tool-simulation）

GE streamAssist v1 没有函数调用能力。本服务用提示词中介模拟补齐：把 OpenAI `tools` 编码进 `query.text`，把模型输出里的围栏块转回 OpenAI 兼容的 `tool_calls` 帧。缺省关闭；只在 `enabled=true` 且 caller 命中灰度名单时生效。

### 环境变量（缺省值与 `src/config.ts` 一致）

| 变量 | 缺省 | 说明 |
| :--- | :--- | :--- |
| `ADAPTER_TOOL_SIMULATION_ENABLED` | `false` | 总开关，只认字面量 `true` |
| `ADAPTER_TOOL_SIMULATION_CALLERS` | 空 | 灰度名单，逗号分隔 caller_id，`*` 表示全部 |
| `ADAPTER_TOOL_SIM_MAX_TOOLS` | `64` | 单请求工具数量上限 |
| `ADAPTER_TOOL_SIM_MAX_SCHEMA_BYTES` | `32768` | 工具清单序列化字节上限 |
| `ADAPTER_TOOL_SIM_NAME_LOG_ALLOWLIST` | 空 | 允许明文进日志的工具名 |

### 协议语法与回环要求

- 模型侧唯一调用语法：```` ```jupiter-tool-call ```` 围栏，块内单个 JSON 对象，`calls` 为非空数组。协议版本标记 `JUPITER_TOOL_SIM_V1` 写在协议段首尾标记里。
- 调用 ID 由 adapter 签发：`call_jup_` + 12 位小写 hex。模型 JSON 里的 `id` 字段被忽略。
- 客户端回环：拿到 `tool_calls` 后，把结果以 `role:"tool"` 消息（带 `tool_call_id`）与原 assistant 消息一起重发全量历史。adapter 不保存任何会话状态，待匹配集合完全从本轮 `messages` 派生。
- 孤儿 400：`role:"tool"` 的 `tool_call_id` 缺失、字符集非法或不命中本轮 assistant `tool_calls` 时拒绝（HTTP 400），错误码 `orphan_tool_message`，不调用上游。
- 注入信任边界：工具结果正文经 JSON 转义后包进 `<jupiter-untrusted-data>` 数据段，无法伪造闭合标签或新围栏。adapter 不判参数语义、不执行任何工具，调用是否执行、是否越权由客户端全权确认。

### 可观测性与能力发现

- 每个聊天响应带头 `x-jupiter-tool-calling: simulated|disabled`。
- `/v1/models` 每个 model 带 `capabilities.tool_calling`，取值同上。
- 结构化事件 `msg=tool_simulation`：phase 四枚举（request_encoded/calls_emitted/parse_recovered/request_rejected），outcome 为 ok + 解析七枚举 + 请求拒绝四枚举；工具名只记 SHA-256 前 12 位，白名单命中才记明文。事件不含 prompt、参数值、结果正文或凭据。

### 执行边界自查（任务 3.5，2026-12-28）

`grep -rn "child_process|worker_threads|node:net|node:dgram|fetch(" src/protocol/tool-simulation/` 零命中：tool-simulation 模块不 import 子进程/网络模块、不创建任何 fetch、不维护工具注册表或执行器。工具调用只到「产出 OpenAI 帧」为止。配套测试断言：一次 tool_calls 响应后 executor 正常结束、连续两次请求进程内状态互不影响（`test/unit/tool-simulation-security.test.ts`）。

### 探针状态与回滚

- 真实 GE 探针未运行（BLOCKED-ON-USER，烧 Assistant 额度）。离线确定性语料 55 条与切分一致性测试全绿；探针 scaffolding 见 `scripts/tool-probe/README.md`（缺参拒绝运行）。go/no-go 结论待探针运行后回填本节与 change 目录 `probe-report.md`。
- 回滚：把 `ADAPTER_TOOL_SIMULATION_ENABLED` 改回 `false` 并 `rollout restart` 即回到丢弃模式语义（ea59a52 行为）；灰度名单清空同样生效，无需回退代码。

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
