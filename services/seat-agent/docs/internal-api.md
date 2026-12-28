# seat-agent 内部接口文档（冻结面）

> **冻结：add-seat-pool-scheduling 依赖此文档。**
> 本文档描述 seat-agent（每坐席身份一个 agy-shell 子进程的 pod 内管理服务）对内暴露的
> HTTP 接口，是 seat-router（通道二调度服务，把平台请求路由到坐席身份）的消费契约。
> 变更本文档描述的行为必须走 OpenSpec 变更评审，不得在实现侧单方面漂移。
> 实现源：`services/seat-agent/src/server.ts`；契约测试：`test/unit/api-contract.test.ts`。

服务默认监听 `127.0.0.1:8790`（`AGENT_PORT` 可改）。除 `/healthz` 与 `/metrics` 外全部
路由要求服务间认证（见「认证要求」）。所有错误响应统一包络：

```json
{ "error": { "code": "<snake_case 本地码>", "message": "<一句话原因>" } }
```

---

## 1. 端点清单（9 条）

### 1.0 GET /metrics

Prometheus 文本格式指标端点（`text/plain; version=0.0.4; charset=utf-8`）。不挂认证，
暴露面与 `/healthz` 同级（只读观测面，无变更操作）。

聚合两个来源：

- seat-agent 自身进程指标（启动失败、健康失败、实例 RSS gauge）；
- 各存活实例 agy-shell 回环口 `http://127.0.0.1:<port>/internal/metrics` 的 JSON 快照
  （回合耗时 histogram、取消、MCP 超时、用量缺失、轨迹清理等七类信号），聚合时给
  agy-shell 样本追加 `identity_id` 标签，防多实例同名序列冲突。

单实例源不可达（超时/非 200/解析失败）时降级跳过该实例，整体仍 200。histogram 快照
无分桶，渲染为 `# TYPE <name> summary` 并输出 `<name>_count` / `<name>_sum` 两条样本。
未登记进 `@jupiter/contracts` METRIC_CATALOG 的指标名照常渲染，HELP 行回退为指标名。

```
# HELP jupiter_request_duration_ms 请求端到端延迟
# TYPE jupiter_request_duration_ms summary
jupiter_request_duration_ms_count{caller_id="seat-agent",channel="channel2",identity_id="agy-001"} 2
jupiter_request_duration_ms_sum{caller_id="seat-agent",channel="channel2",identity_id="agy-001"} 123
```

### 1.1 GET /healthz

pod 健康聚合。k8s 探针面，不挂认证。`healthy` = ready|busy|idle 三态实例计数（活且可
服务）；`unhealthy` = 处于 unhealthy 的 identityId 列表（这些身份不再派单）；`states` =
七态零填充计数（starting/ready/busy/idle/unhealthy/draining/stopped）；`degraded` =
上游熔断缓存命中的身份列表（healthOk===false 的存活实例，附 reason，harden-agy-runtime
tasks 2.2 追加字段；`healthy` 计数口径不变，degraded 不是生命周期状态）。rounds 路由
据同一缓存做快速拒绝（见 1.6），agy-shell breaker 为最终裁决。

```json
// 200
{
  "healthy": 2,
  "unhealthy": ["agy-003"],
  "states": { "starting": 0, "ready": 1, "busy": 1, "idle": 0, "unhealthy": 1, "draining": 0, "stopped": 0 },
  "degraded": [{ "identityId": "agy-001", "reason": "channel_frozen" }]
}
```

### 1.2 GET /v1/identities

列出本 pod 全部身份实例的健康面。

```json
// 200
{
  "instances": [
    { "identityId": "agy-001", "state": "ready", "activeRounds": 0, "lastActivityAt": "2026-12-23T05:00:00.000Z", "pid": 4321 }
  ]
}
```

`lastActivityAt` 来自 agy-shell /healthz 的最近回合完成时刻，可能为 null（从未完成回合）。

### 1.3 GET /v1/identities/:identityId

单个实例健康面。

```json
// 200
{ "identityId": "agy-001", "state": "ready", "activeRounds": 0, "lastActivityAt": null, "pid": 4321 }
// 404
{ "error": { "code": "identity_not_found", "message": "no instance agy-404" } }
```

### 1.4 POST /v1/identities/:identityId/start

拉起一个新身份实例（分配身份目录 → 校验 agy 发布物摘要 → spawn agy-shell → 等就绪）。
**只对未注册身份生效**：任意已注册实例（含 ready/busy/starting/idle/unhealthy/draining）
一律 409，存量实例的生命周期管理走 stop/drain 与健康面。

**每 Pod 实例上限**（harden-agy-runtime tasks 2.3）：`AGENT_MAX_INSTANCES`（正整数，
缺省 4）按「非 stopped 存量实例 + 在途启动数」计数，达到上限返回 503
`instance_limit_reached`（body 附 `limit` 与 `active` 计数，不含敏感信息）。

**stopped 实例已从注册表移除**（harden-agy-runtime tasks 2.4 停止注销，有意修订本节
原「stopped 也 409」冻结语义）：实例 stop 成功后由注册表删除并释放名额，同一
identityId 重新 start 走全新工厂流程，得 202。上游（seat-router）不消费 start/stop，
该修订不影响既有分发链路。

```json
// 202（body 为拉起完成后的状态，当前实现即 ready）
{ "state": "ready" }
// 409（已注册且未注销——非 stopped 态）
{ "error": { "code": "instance_busy", "message": "identity agy-001 已注册（state=ready），start 仅用于拉起新身份" } }
// 400（identityId 未过白名单，身份目录分配被拒绝）
{ "error": { "code": "invalid_identity_id", "message": "identityId 不匹配白名单 ^[a-z0-9][a-z0-9._-]{0,63}$" } }
// 503（pod 实例数达 AGENT_MAX_INSTANCES 上限）
{ "error": { "code": "instance_limit_reached", "message": "pod 实例数已达上限（4/4），不拉起新身份" }, "limit": 4, "active": 4 }
// 500（spawn/摘要校验/就绪等待失败等）
{ "error": { "code": "instance_start_failed", "message": "实例启动失败：<原因>" } }
```

约束：identityId 必须匹配 `^[a-z0-9][a-z0-9._-]{0,63}$`（它同时是身份目录名，白名单拒绝
`..`、路径分隔符与绝对路径逃逸）。启动失败的实例不进注册表；失败观测走
`jupiter_agy_process_start_failures_total` 指标与服务日志。

### 1.5 POST /v1/identities/:identityId/stop

强制停止实例（SIGTERM → 宽限 → SIGKILL）。有在途回合时拒绝并引导先 drain。
**stop 成功后实例从注册表删除并释放名额**（harden-agy-runtime tasks 2.4）：同一
identityId 重新 start 得 202（见 1.4）。

```json
// 202
{ "state": "stopped" }
// 409（在途回合 > 0，body 附 activeRounds；实例不注销）
{
  "error": { "code": "instance_busy", "message": "identity agy-001 有 2 个在途回合，先 POST /v1/drain" },
  "activeRounds": 2
}
// 501（实例未实现强制停止面，harden-agy-runtime tasks 2.4 起；旧实现误回 500 instance_start_failed）
{ "error": { "code": "stop_not_supported", "message": "实例不支持 stop（未实现强制停止面）" } }
// 404
{ "error": { "code": "identity_not_found", "message": "no instance agy-404" } }
```

### 1.6 POST /v1/identities/:identityId/rounds

回合转发：把一次模型请求透传给该身份的 agy-shell `POST /v1/chat/completions`。

请求体（冻结形态；`stream` 可选，其余必填）：

```json
{
  "correlation_id": "req_6f0a2b7c-9d1e-4f5a-b8c3-2e1d0a9b8c7d",
  "attempt_id": "att_5c4b3a2e-1d0c-4b5a-9f8e-7d6c5b4a3f2e",
  "session_key": "chat:session-881",
  "model": "agy-default",
  "messages": [{ "role": "user", "content": "帮我查一下今天的日程" }],
  "stream": false
}
```

头映射（seat-agent → agy-shell）：

| rounds 请求体字段 | 转发目标 |
| :--- | :--- |
| `correlation_id` | 请求头 `x-jupiter-correlation-id` |
| `attempt_id` | 请求头 `x-jupiter-attempt-id`（agy-shell 以它为 roundId） |
| `session_key` | 请求头 `x-agy-session` |
| `model` / `messages` / `stream` | JSON 体原样（关联字段从转发体剥离） |

`correlation_id` 满足 contracts 形态（8-128 位 `[A-Za-z0-9._:-]`）；`attempt_id` 满足
`att_<uuid>`。校验失败 → 400 `invalid_request`。

响应：

```json
// 200：agy-shell 响应原样透传（状态码、content-type、body）
{ "id": "chatcmpl-...", "object": "chat.completion", "choices": [ ... ] }
// 404（身份未注册）
{ "error": { "code": "identity_not_found", "message": "no instance agy-404" } }
// 503（实例非 ready/busy、pod 排空中、无存活 agy-shell 句柄、上游熔断缓存命中）
{ "error": { "code": "identity_unavailable_local", "message": "identity agy-001 状态 idle，不接新回合" } }
// 503（上游熔断缓存命中形态，harden-agy-runtime tasks 2.2；agy-shell breaker 为最终裁决）
{ "error": { "code": "identity_unavailable_local", "message": "identity agy-001 上游熔断（channel_frozen），暂不接新回合（agy-shell breaker 为最终裁决）" } }
// 502（agy-shell 进程不可达）
{ "error": { "code": "round_upstream_unreachable", "message": "agy-shell 转发失败：<原因>" } }
```

503 口径说明：`identity_unavailable_local` 是 pod 本地码（后缀 `_local`），与 contracts 的
draft 码 `identity_unavailable` 不是同一个码。后者是通道调度语义（「全部坐席在冷却/冻结
或并发已满」），draft 期间服务实现不得使用；pod 内实例不可服务的本地拒绝用本码，见第 3 节。

转发期间实例 `activeRounds` +1（ready→busy），回合结算（应答完成 / 上游失败 / 客户端
断开）后 -1（归零回 ready）。该计数是 reaper 空闲回收与 stop 守卫的判定输入。

### 1.7 POST /v1/rounds/:roundId/cancel

取消一个在途回合。`roundId` = 发起回合时的 `attempt_id`。seat-agent 按内部登记表寻址到
对应 agy-shell，透传其 `POST /internal/rounds/:roundId/cancel`（agy-shell 回环路由，
免鉴权），并把上游状态与 body 原样回传。

```json
// 200（agy-shell 回传原样）
{ "cancelled": true }
// 404（roundId 不在本 pod 在途登记表，或回合已结束）
{ "error": { "code": "round_not_found", "message": "no in-flight round att_..." } }
// 502（所在身份的 agy-shell 不可达）
{ "error": { "code": "round_upstream_unreachable", "message": "..." } }
```

### 1.8 POST /v1/drain

排空本 pod：不再接新回合，等在途回合结束。**同步语义**：返回即代表排空终局。

请求体（均可选）：

```json
{ "timeout_ms": 30000 }
```

响应：

```json
// 200 排空完成
{ "completed": true, "unfinished": [] }
// 200 等待超时（仍是 200：spec 要求 MUST 返回未完成清单，超时不是错误响应）
{ "completed": false, "unfinished": [ { "identityId": "agy-001", "roundIds": ["att_..."] } ] }
// 409 已在排空
{ "error": { "code": "drain_in_progress", "message": "排空已在进行中" } }
```

语义约束：

- drain 进入后本 pod 拒绝新回合（rounds → 503 `identity_unavailable_local`）。
- 排空成功后 draining 标记保持（Pod 随之退场）；重复 drain → 409。
- 排空执行器异常时返回 500 `internal_error` 并复位标记，允许重试。

**当前实现状态**：真实排空已随 add-agy-runtime Task 11 落地（`src/drain.ts`，经
`opts.drain` 注入）——等待在途回合结束（轮询登记表）、超时返回未完成清单并保持子进程
运行（不强杀，实例停在 draining，清场归调用方：再等完成或显式 stop）、完成后逐实例
stop 并从注册表注销（harden-agy-runtime tasks 2.4 停止注销）。busy 实例进入排空时推入
draining 态；上述请求/响应契约形态不变，seat-router 按冻结契约编程即可。

---

## 2. SSE 直通与断开语义

`rounds` 请求体 `stream: true` 时走 SSE（Server-Sent Events，`text/event-stream` 分片流）
直通：

- seat-agent 不解析、不缓冲、不改写 agy-shell 的 SSE 分片；上游状态码与响应头（剥离
  `connection`/`transfer-encoding`/`content-length` 等逐跳头）原样回给调用方，分片到达
  即转发。
- **客户端断开即断上游**：调用方连接关闭（响应未写完即 close）→ seat-agent abort 对
  agy-shell 的转发请求 → agy-shell 感知断流并把该回合按 `client_disconnected` 收敛
  （回合登记注销、activeRounds 归位）。调用方断开后不应期待收到任何后续数据。
- 上游断流（agy-shell 提前结束）同理：分片流提前收尾，回合按失败结算。
- 分片透传由契约测试钉住（`test/unit/api-contract.test.ts`）；「客户端断开 → agy-shell
  回合终止」的全链路进程测试在 `test/process/drain.test.ts` 场景 d 覆盖（真实 agy-shell
  进程参与）。

非流式（`stream` 缺省或 false）时，seat-agent 缓冲 agy-shell 的完整响应后按上游状态码与
content-type 原样返回；上游错误响应（agy-shell 的 OpenAI 形态错误体）也原样透传，不转
成本文档的 `{error:{code,message}}` 包络——只有 seat-agent 自身产生的错误才用本包络。

---

## 3. 错误码对照

seat-agent 的错误响应一律 `{error:{code,message}}`。码分三类：

### 3.1 本地码（seat-agent 自有，contracts 无对应非 draft 条目）

| 码 | HTTP | 触发场景 |
| :--- | :--- | :--- |
| `unauthorized` | 401 | 配置了 AGENT_SERVICE_TOKEN 且 Bearer 不符（含缺失） |
| `invalid_identity_id` | 400 | identityId 未过白名单（身份目录分配被拒） |
| `invalid_request` | 400 | rounds 请求体缺失/形态不合法 |
| `identity_not_found` | 404 | 身份未注册（contracts 可用集无 404 身份码，故用本地码；含已 stop 注销后的实例） |
| `instance_busy` | 409 | start 打已注册实例；stop 有在途回合 |
| `round_not_found` | 404 | roundId 不在在途登记表 |
| `identity_unavailable_local` | 503 | 实例非 ready/busy、pod 排空中、无存活 shell 句柄、上游熔断缓存命中 |
| `instance_limit_reached` | 503 | pod 实例数达 AGENT_MAX_INSTANCES 上限（harden-agy-runtime tasks 2.3） |
| `stop_not_supported` | 501 | 实例未实现强制停止面（harden-agy-runtime tasks 2.4 起） |
| `round_upstream_unreachable` | 502 | agy-shell 进程不可达 |
| `drain_in_progress` | 409 | drain 二连 |
| `instance_start_failed` | 500 | 实例拉起失败（spawn/摘要/就绪超时等） |
| `internal_error` | 500 | 未分类（排空执行器异常等） |

`identity_unavailable_local` 命名说明：带 `_local` 后缀是为了与 contracts 的 draft 码
`identity_unavailable` 区分——error-codes.ts 纪律规定 draft 码服务实现 MUST NOT 使用，
而该 draft 码的调度语义（全池无可用身份：冷却/冻结/并发满）归属 seat-router。

### 3.2 contracts 可用集（非 draft，`@jupiter/contracts` ERROR_CODE_CATALOG）

seat-agent 仅复用其中的 `internal_error`（500，未分类服务端错误）。其余可用码
（caller_api_key_* / caller_disabled / model_not_allowed / caller_rpm_limit_exceeded 等）
是平台准入与通道一语义，seat-agent 不产生。

### 3.3 draft 码（留待调度 change 定案，本服务不使用）

| 码 | channel | 状态 |
| :--- | :--- | :--- |
| `identity_unavailable` | channel2 | draft；「无可用坐席身份」的调度语义，add-seat-pool-scheduling 定案后由 seat-router 使用 |
| `daily_quota_exhausted` | channel1 | draft；通道一日池额度 |
| `channel_frozen_by_tos` | channel2 | draft；条款熔断 |

---

## 4. 认证要求

- **/v1 全部路由**（identities / start / stop / rounds / cancel / drain）：配置了
  `AGENT_SERVICE_TOKEN` 时，请求必须携带 `Authorization: Bearer <token>`，不符（含缺失、
  多值头、前缀不对）→ 401 `unauthorized`，**不进入路由处理器**——spec「未认证管理请求」
  不得执行启动、停止或排空，由认证 hook 在处理器前拦截保证。
- **/healthz**：不挂认证（k8s 探针不携带服务间令牌）。它是只读聚合面，无变更操作。
- **/metrics**：不挂认证（harden-agy-runtime tasks 2.1）。Prometheus 抓取面与 `/healthz`
  同级暴露：只读观测聚合，无变更操作；抓取方（监控采集器）不携带服务间令牌。
- **绑定收口**：`AGENT_SERVICE_TOKEN` 未配置时，服务强制绑定 `127.0.0.1`（即使
  `AGENT_LISTEN_HOST=0.0.0.0` 也被拦下）；配置了 token 才允许按 `AGENT_LISTEN_HOST`
  绑定非回环地址。即「无 token ⇒ 只可能从本机访问」。
- seat-agent → agy-shell 的转发（chat / cancel）走 127.0.0.1 回环，免 Bearer（agy-shell
  侧未配置 authToken 时跳过校验；cancel 路由本就仅限回环）。

---

## 5. 环境契约表（seat-agent → agy-shell，Task 7 冻结的 6 个 env）

seat-agent spawn 每个身份的 agy-shell 子进程时按下表注入环境变量。前四个由 seat-agent
按身份组装（env 先过 `sanitizeShellEnv` 剔除 `AGY_STATE_DIR`，防绕过身份目录隔离），
后两个由 `spawnShellProcess` 强制注入。agy-shell 侧按此消费，两侧漂移即契约破坏。

| 环境变量 | 注入方 | 值与语义 |
| :--- | :--- | :--- |
| `AGY_SHELL_IDENTITY_ID` | seat-agent（按身份） | 本子进程服务的坐席身份 id；agy-shell 回填 /healthz 的 identity_id 与台账事件 |
| `AGY_SHELL_IDENTITY_ROOT` | seat-agent（按身份） | 身份目录 `<AGENT_IDENTITY_ROOT>/<identityId>`；agy-shell 的会话状态与应用数据只落在此目录内 |
| `AGY_SHELL_READY_FILE` | seat-agent（每次拉起唯一路径） | 就绪握手文件；agy-shell 监听完成后写入 `{pid, port}`，seat-agent 轮询该文件判定就绪 |
| `AGY_SHELL_PORT` | spawnShellProcess 强制 | 恒为 `0`：监听端口交给内核分配，父进程零猜端口，实际端口以就绪文件为准 |
| `AGY_BIN` | seat-agent（来自 AGY_AGENT_AGY_BIN） | agy 发布物路径；spawn 前已按收据/期望摘要校验，agy-shell 以它拉起 vendor CLI |
| `AGY_CLI_DISABLE_AUTO_UPDATE` | spawnShellProcess 强制 | 恒为 `1`：子进程运行期禁 CLI 自动更新（防止运行中拉取未校验产物） |

seat-agent 自身的配置面（`AGENT_*` / `AGY_AGENT_*`，监听端口、认证 token、空闲阈值、
收据路径等）见 `src/config.ts` 的 `SeatAgentConfig`，不属于本 HTTP 冻结面。

---

## 6. 实例状态速查（读接口的口径）

七态：`starting`（拉起中）、`ready`（可接回合）、`busy`（有在途回合）、`idle`（超过空闲
阈值，待回收）、`unhealthy`（进程异常退出/启动失败，不派单）、`draining`（排空中，不接
新回合）、`stopped`（终态，资源已释放）。rounds 路由只接受 `ready` / `busy` 两种状态，
其余一律 503 `identity_unavailable_local`。
