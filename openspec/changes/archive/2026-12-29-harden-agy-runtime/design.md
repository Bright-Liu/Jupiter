# Design

## Context（现状锚点，行号以 2026-12-28 master 为准，可能漂移，以符号为准）

### agy-shell

- 缓存串目录：`startShellServer` 在 `services/agy-shell/src/server.ts` 构造 `new AgyModelCatalog({ cacheDir: undefined, ... })`；`AgyModelCatalog` 构造函数（`src/vendor/catalog.ts`）在 cacheDir 缺省时回退 `path.join(os.homedir(), '.dsh', 'cache')`，文件名固定 `dsh-agy-native-catalog.json`。seat-agent 拉起子进程时只注入 `AGY_SHELL_IDENTITY_ROOT`，不切换 HOME（`services/seat-agent/src/instance.ts` 的 env 组装、`src/shell-process.ts` 的 `sanitizeShellEnv` 只剔 `AGY_STATE_DIR`），同 Pod 多身份共享同一 HOME 缓存文件。
- 健康恒绿：`/healthz` 处理器（server.ts）固定输出 `ok: true`，仅附 `breaker.snapshot()` 与 `persisted:false`；`ChannelBreaker`（`src/breaker.ts`）已有 `frozen`、`cooldownUntil`、`check()` 语义但未参与 ok 计算。
- JSON-RPC 写点：`src/vendor/acp-client.ts` 中 `#writeJsonRpc` 定义为单行 `this.#proc.stdin.write(JSON.stringify(...) + '\n')`；四个调用点为 `cancelPrompt`（已有 try/catch）、`session/request_permission` 响应、未支持方法响应、`#rpc` 请求帧（已有 try/catch）。stdin 已有 `error` 监听转 `#handleFatalClose`，但 stdout `data` 回调内的两处响应写（约 480、533 行）无同步保护，写异常会变成 EventEmitter 回调内抛出。
- 图片静默丢弃：`src/openai-translate.ts` 的 `textOfContent` 只取 `part.text`，`buildRequestMessages` 对 user 消息只生成 `{ type: 'text', text }` 块；全文件无 image 处理。vendor 侧 `session-sync.ts` 已有 `ImageBytesLoader` 与 `type: 'image'` 块、`appendBlocksWithImages` 能力可承接。
- 工具结果回灌：`session-sync.ts` `buildIncrementalPromptParts` 把 tool 消息包成 `<tool_result id="${toolMsg.toolCallId}" status="${...}">\n${out}\n</tool_result>`，属性与正文均无转义。
- 清洗作用域：`cleanSystemPromptText`（session-sync.ts）是纯字符串函数，返回新串；调用点在 `trajectory-db.ts`（`initialCombinedSystem` 约 214 行、逐条 system 约 297 行）与 session-sync.ts 内部拼接路径，均作用于派生字符串，不回写消息对象。
- 挂起工具：`McpSessionEndpoint.#pendingById` / `#dispatchedIds`（`src/vendor/mcp-bridge.ts`）保存已派出未结算调用；worker-pool.ts `streamTurn` 用 `pendingToolCallIds` 规划 `resolve-pending-tools`；现有超时只有单回合 `roundTimeoutMs`（server.ts 的 abort 定时器，缺省 300000ms）与空闲 `idleTtlMs`（缺省 15 分钟），没有「工具已派出、等客户端续接」状态的独立 TTL。
- 轨迹路径与清理：`resolveAgyConversationDbPath`（`src/vendor/trajectory-db.ts`）= `$AGY_STATE_DIR/conversations/<sessionId>.db` 或 `checkAgyStateDirectory().stateDir/conversations/...`，后者取 `os.homedir()/.gemini/antigravity-cli`；全文件无 mtime/unlink/retention 逻辑。

### seat-agent

- 无 `/metrics`：`src/server.ts` 只有 `/healthz` 与 `/v1/*` 共 8 条路由；`src/metrics.ts` 已有 counter/gauge 注册表与快照（启动失败、健康失败、RSS 三个名字），但无 HTTP 暴露面。seat-router 的 `/metrics`（`services/seat-router/src/observability/metrics.ts`）已用 Prometheus 文本格式，可作格式基准。agy-shell `/internal/metrics` 输出 JSON 快照（含 histogram count/sum/min/max）。
- 健康不消费 ok：`InstanceRegistry.podHealth()` 只按七态计数；`IdentityInstance.pollHealth()` 已拉取并缓存 `ShellHealth`（接口已含可选 `ok`），但 `ok` 从未被读取；reaper tick 用 `active_rounds` 与 `last_activity_at` 判空闲。
- 上限与注销缺失：`loadConfig` 无 maxInstances；`InstanceRegistry` 只有 add/get/list，无 delete；stop 路由对 `inst.stop === undefined` 返回 500（码还是 `instance_start_failed`）；生产 `IdentityInstance.stop()` 已实现 SIGTERM→5s 宽限→SIGKILL，但停止后实例仍占注册表，start 对任何已注册态（含 stopped）一律 409。seat-router 的 `scheduling/seat-agent-http.ts` 只消费 rounds 与 cancel，不消费 start/stop/healthz，注销语义变更不影响现有分发链路。
- 配置：`AGY_AGENT_AGY_BIN` 缺省 `'agy'`（`src/config.ts` 约 97 行），无路径存在/可执行校验；生产清单显式注入 `/opt/agy/antigravity` 与收据路径。
- init 缺失：`services/seat-agent/Dockerfile` 运行层基于 `node:22-bookworm-slim`，`USER node` 在约 101 行，`CMD ["node","dist/main.js"]` 在约 116 行，无 tini/dumb-init。
- 信号排空不完整：`src/main.ts` 已有 SIGINT/SIGTERM 处理，但只 `reaper.stop()` + `app.close()` + `process.exit(0)`，不调用 `drain.ts`、不等待在途回合、不停止 IdentityInstance 子进程。`drain.ts` 与 `/v1/drain` 已实现完整的「推 draining → 轮询在途登记表 → 超时回未完成清单 → 完成后逐实例 stop」。
- 部署预算：`deploy/k8s/seat-agent.yaml` `terminationGracePeriodSeconds: 360`（约 93 行），preStop `sleep 10`（约 213–218 行），注释写明服务侧排空未接线、360s 覆盖 300s 回合上限。

## Decisions（关键决策）

### D1. `/healthz` 保持 HTTP 200，ok 只表达身份级熔断；兼容旧 seat-agent

- `/healthz` 是 k8s liveness/readiness 探针面。熔断/冷却是单个身份的上游服务能力问题，不是 seat-agent 或 agy-shell 进程死亡；若熔断时返回非 200 或把 podHealth 的 healthy 置 0，一个多身份 Pod 中单个身份被 TOS 冻结会导致整个 Pod 被摘流或重启，误伤其余身份。
- 因此 agy-shell 侧：HTTP 恒 200，`ok = !breaker.frozen && now < cooldownUntil 取反`，并新增显式 `status: "ok" | "degraded"` 与 `degraded_reason`（`channel_frozen` / `identity_cooldown`），breaker 快照原样保留。旧版 seat-agent 不读这些字段，行为与今天完全一致（`ShellHealth.ok` 本就是可选字段），满足「健康字段兼容旧 seat-agent」。
- seat-agent 侧：新增轻量周期健康评估（复用 reaper 的 interval tick 或独立 15s 定时器，实现时二选一，优先挂 reaper tick 减少定时器），只在内存保存每实例 `healthOk/healthReason/lastPollAt`；`InstanceRegistry.podHealth()` 在保留 `healthy/unhealthy/states` 原字段的同时**追加** `degraded: [{identityId, reason}]`，不改变 `healthy` 计数口径，避免探针语义漂移。rounds 路由在状态检查之后增加缓存熔断快速拒绝（503 `identity_unavailable_local`），但 agy-shell breaker.check 仍是最终裁决，缓存过期或轮询失败时不拦截。
- 不新增第八个状态：熔断恢复（冷却到期）不需要重启进程；若把 ready→unhealthy 会触发状态机的重启/停止边，语义错误。degraded 是健康子视图，不是生命周期状态。

### D2. `AGENT_MAX_INSTANCES` 缺省 4，计数含 starting，不含 stopped

- 缺省取 4 的依据：add-capacity-control 的 `SLOT_CAPACITY_PODS` 文档示例为每 Pod 4 槽；seat-agent 容器 resources 为 1 CPU / 1Gi 上限，且 limits 是 agent 加全部 agy 子进程合计，4 是保守初值。该值是可配置的生产参数，压测校准归 add-capacity-control / 九江现场。
- 计数口径：`registry.list()` 中非 stopped 实例 + `startInFlight` 中的启动中 identity（startInFlight 的 identity 在工厂 resolve 后才 add，必须补这段窗口，否则并发 start 同一批新身份可绕过上限）。
- 超限返回 503 与本地码 `instance_limit_reached`（与既有 `identity_unavailable_local` 同为 pod 本地码，不进 contracts 可用码集合）。选 503 而非 409：409 表达「该 identity 已存在」，上限是容量条件，语义可重试。
- 停止注销：`IdentityInstance.stop()` 成功（含幂等 stopped）后由注册表删除。删除点放在 server 路由 await `inst.stop()` 成功之后，或给 InstanceRegistry 增加 `remove(identityId)` 由 stop 路由调用；drain 完成路径的逐实例 stop 同样要删。删除后同 identityId 再 start 走全新工厂流程，符合任务「实例停止后清注册表」。internal-api.md 1.4/1.5 与 api-contract.test.ts 中「stopped 仍 409」的旧断言同步改写。
- stop 路由的无 `stop` 分支改为 501 `stop_not_supported`（当前误用 `instance_start_failed` 500）。

### D3. init 选型：tini（apt 书虫源），不用 dumb-init，不用 Docker `--init`

- k8s 不提供 Docker daemon 的 `--init`；dumb-init 需额外下载静态二进制并维护校验，和本仓「构建期校验外部下载」的纪律相比收益不足。
- `node:22-bookworm-slim` 的 Debian bookworm 主源含 `tini` 包；在 runtime stage 的 `USER node` 之前加 `apt-get update && apt-get install -y --no-install-recommends tini && rm -rf /var/lib/apt/lists/*`，随后 `USER node`，`ENTRYPOINT ["/usr/bin/tini","--"]` + 原 `CMD ["node","dist/main.js"]`。
- tini 以 uid 1000 运行（k8s securityContext runAsUser=1000 与 Dockerfile USER 一致）仍可回收孤儿并转发信号；agy-shell 与 agy 都是 node 的子/孙进程，退出的孤儿被 reparent 到 PID 1 的 tini 后回收。

### D4. 排空时限与 360s 宽限的预算关系

- k8s 时间线：preStop `sleep 10` 与 endpoint 摘流并行，10s 后 kubelet 发 SIGTERM；`terminationGracePeriodSeconds: 360` 覆盖 preStop 与 SIGTERM 后的总时长，即 SIGTERM 后实际剩余约 350s。
- 新 SIGTERM 编排复用 `drain.ts`：第一步同步置 `draining=true`（server.ts 闭包内标记当前不对外暴露 setter；实现时把 draining 标记与拒绝逻辑抽成可被 main.ts 调用的 `beginShutdown()`，或经 Fastify decorate），`app.close()` 停止接收新连接；第二步以 `AGENT_SHUTDOWN_DRAIN_TIMEOUT_MS`（缺省 300000ms = 单回合 `AGY_SHELL_ROUND_TIMEOUT_MS` 缺省值）为上限等待在途登记表清空；第三步无论是否超时都 `Promise.all` 逐实例 `stop()`（每个 shell 停止预算 SIGTERM 5000ms + SIGKILL 确认 2000ms，并行执行约 7s），再 `app.close()` 收尾；超时未完成时进程以非零码退出，让 k8s 日志与 Pod 退场事件可区分。
- 预算核对：10（preStop）+ 300（排空）+ 7（停止）= 317s < 360s，留约 43s 余量给调度与容器开销。若运维把排空调大到 >340s，k8s 会先 SIGKILL；配置校验对 `AGENT_SHUTDOWN_DRAIN_TIMEOUT_MS` 只做正数校验，注释/README 写明该公式而不硬编码 k8s 值（同一镜像可能用于不同宽限的环境）。
- `/v1/drain` 路由语义不变（它的 30s 缺省 `DEFAULT_DRAIN_TIMEOUT_MS` 是运维同步调用面，与进程关停的 300s 独立）；SIGTERM 路径用新的 300s 配置。

### D5. #17 缓存目录用 identityRoot 派生，不用 checkAgyStateDirectory

- 候选一：`path.join(cfg.identityRoot, 'cache', 'model-catalog')`。identityRoot 是 seat-agent 用 `allocateIdentityDir` 分配的权威每身份目录（`/data/identities/<id>`），隔离性确定。
- 候选二：`checkAgyStateDirectory().stateDir`（`~/.gemini/antigravity-cli`）。它由共享 HOME 派生，当前是否被 `--gemini-dir` 重定向正是 #16 真机未验证的问题；在现场结论出来前用它做缓存目录会把未知路径耦合进隔离修复。
- 定案候选一，并在 #16 现场验证后由后续 change 决定是否把轨迹库路径也切到 `<identityRoot>/gemini/antigravity-cli`。`AgyModelCatalog` 已接受 `cacheDir`，只需 server.ts 传值并 `mkdirSync(..., {recursive:true})`；直构 ShellConfig 的测试路径无 identityRoot 时保留 undefined（测试用 tmp 目录注入，不写真实 HOME）。

### D6. #22 挂起工具 TTL 落点与缺省 600s

- 状态载体在 `McpSessionEndpoint.#pendingById` 与 worker 的 `#inFlightPrompt`；TTL 由 worker-pool 在工具批次派出（`onNextBatch`/批量入队）时启动，在 `resolveToolCall` 全部结算、abort 或 dispose 时清除。
- 到期动作复用现有中止原语：`endpoint.cancelAllPending('tool pending TTL')` + `client.cancelPrompt(sessionId)` + 向 turn 队列推 `aborted`/错误事件并结束该 generator，使 worker 的 busy 复位、槽位可再用；指标用既有约定名 `jupiter_agy_mcp_timeouts_total`（agy-shell metrics 注释中已预登记该名，本 change 补写入点并在 contracts 转正）。
- 缺省 600000ms（10 分钟）的理由：它覆盖「模型输出 tool_calls → 调用方执行工具 → 带 tool 结果发起下一 HTTP 回合」的正常多回合间隔，又明显短于 worker 空闲 TTL（15 分钟）与无限挂起；该值是草案决策，用户评审与九江压测可调整。配置键 `AGY_SHELL_TOOL_PENDING_TTL_MS`，正数校验，0 不做「禁用」语义（避免再次出现无界挂起）；如评审需要开关，用极大值而非 0。

### D7. #24 清理策略与指标

- 目录：`resolveAgyConversationDbPath('')` 不好复用（会拼出空 session 文件名）；实现抽出 `resolveConversationsDir(env)` 返回 `path.join(stateDir, 'conversations')`，路径解析口径与现有 db 路径严格同源。
- 清理对象：`*.db`、`*.db-wal`、`*.db-shm`，按 `mtimeMs < now - retentionDays*86400_000`；只 `readdir` 该目录一层，不递归、不跟随符号链接（`Dirent.isFile()` 且非 symlink），删除前再次 `path.dirname` 校验等于 conversations 目录，防配置错误导致路径逃逸。
- 调度：server 启动后执行一次（unref timer，不阻塞监听），之后每 24h 一次；计数写 `jupiter_agy_trajectory_files_deleted_total`（contracts 新增登记），日志只记删除文件数与释放字节数，不记 sessionId 之外的内容（sessionId 本身是文件名，按既有日志口径可保留）。
- 活跃库保护：WAL 模式下活跃会话的 `.db` mtime 会随 checkpoint/write 更新；保留期缺省 14 天，远大于最长回合与粘滞会话窗口。

### D8. #20 错误码走 contracts 转正，接受 seat-router 小同步

- 现状 contracts 非 draft 共 13 个（含 channel2 三个 model_dispatch 派发码，master f5d7022 登记）；agy-shell 现有 `invalid_request`、`round_timeout` 等是服务本地码，未进 contracts。
- 本 change 按任务指示走契约扩展：`error-codes.ts` 新增 `image_input_unsupported`（400 / retry none / channel2 / draft:false）。`error-codes.test.ts` 强制非 draft 集合与 `services/seat-router/src/errors.ts` 的 `AppErrorCode` 联合 + `STATUS_BY_CODE` 完全一致，因此同一 apply 必须在 seat-router errors.ts 联合类型与状态表补该码（400），RETRYABLE_CODES 不动。seat-router 不产生该码，仅是契约一致性镜像；这是测试设计的既有纪律，不是跨服务功能改动。
- 若评审不希望本 change 触碰 seat-router，则退路是把错误码留在 agy-shell 本地码（如 `image_input_unsupported` 作为本地 OpenAI error code，不进 contracts），并在 proposal/spec 降级该要求；当前草案按「缺码走契约扩展」的任务指示取前者。

## Implementation Notes（实施补记，2026-12-28 apply 阶段）

- D1 实现选择（#18 seat-agent 侧）：健康轮询**挂 reaper tick**（不新增 15s 独立定时器，减少定时器面），每 tick 对全部存活实例 `pollHealth()` 并经 `recordHealthObservation` 缓存 ok/reason；轮询失败（null）保持旧缓存不翻转。rounds 闸门消费实例缓存，开关 `AGENT_HEALTH_GATE_ENABLED` 缺省 true。
- D5/D7 补充——轨迹清理安全门（#24）：清理仅在显式 `AGY_STATE_DIR` 下生效；无覆盖时的 HOME 缺省路径（`~/.gemini/antigravity-cli`）与 `--gemini-dir` 的真实关系正是 tasks 3.5（#16）真机未验证项，结论落地前对该路径的删除一律跳过，防在开发机共享 HOME 上误删真实会话库。九江 Pod 由 seat-agent 拉起的 agy-shell 也不透传 `AGY_STATE_DIR`（sanitizeShellEnv 剔除），故清理在 #16 路径定案前实际处于待命态——有意为之的保守取舍，随 #16 的后续修复任务一并转正。
- tasks 2.1 指标定名决策：回合耗时指标不新增 `jupiter_agy_round_duration_ms`，复用已登记的 `jupiter_request_duration_ms`（agy-shell 已按 caller_id/channel 口径写入该名，聚合层不改名映射，避免同一事实两个稳定名）。
- #21 落法：正文做 XML 文本转义（& < >）、属性做 XML 属性转义（& < > " '）；agy 不对回灌帧做 XML 解析，转义只把标签序列退化为字面文本，不破坏消费形态。
- #22 落法：TTL 定时器挂在 SessionRuntime（工具批次交付时启动），到期 `cancelAllPending` + `cancelPrompt` 并触发宿主回调（server 接线为 `jupiter_agy_mcp_timeouts_total`）；新回合开始、挂起结算、abort、prompt 完成、回合未交付收尾与 dispose 时清除（unref）。
- #19 落法：`#writeJsonRpc` 收敛为唯一写入边界（序列化 + stdin 写两段 try/catch → `#handleFatalClose`），cancelPrompt 原局部 try/catch 移除；测试用「夹具打印 request_permission 后立即退出」的多轮事件竞速采样钉住无 uncaught。

## Risks（风险与缓解）

- vendor 代码升级冲突：#19/#21/#22/#23/#24 的修改点集中在标注「Vendor 来源：dsh-agy-native @ a93fb2b，当前修改清单为空」的 `src/vendor/` 文件（catalog.ts 头注明确写了修改清单纪律）。本 change apply 时必须同步更新各 vendor 文件头的「本 change 内的修改清单」注释，列出修改点；未来从上游重新同步 vendor 时，这些点会冲突，需要按清单重新应用。缓解：改动尽量小而局部（写入包装函数、转义纯函数、TTL 控制器、清理独立模块），不重写同步算法；优先新增独立小模块（如 `tool-result-escape.ts`、`trajectory-retention.ts`）再在 vendor 文件内接一行调用，缩小冲突面。
- 真机路径未知（#16）：`checkAgyStateDirectory()` 基于 HOME 的 `~/.gemini/antigravity-cli` 与 `--gemini-dir` 实际落盘的关系未在真机验证；trajectory-db 读取（loadSession 前的 db 修复）可能在真机找不到文件。缓解：本 change 不把清理/缓存切换到该未知路径（D5/D7 清理仍沿用同一解析口径，保证清理的就是读取的目录）；#16 标 BLOCKED-ON-九江现场，与 add-seat-dispatch 4.2/5.1 同轮验证：在真机跑一轮多轮对话后 `find /data/identities -name '*.db'` 与容器内 `~/.gemini` 对比，记录实际路径，再决定是否补身份目录派生改造。
- 健康聚合误判：轮询缓存可能在 agy-shell 重启窗口过期。缓解：seat-agent 侧快速拒绝只是优化，agy-shell breaker 与进程退出事件是最终裁决；轮询失败沿用 reaper 既有「不可观测不动作」策略。
- 停止注销与冻结文档冲突：internal-api.md 是 add-seat-pool-scheduling 依赖的冻结面，旧文字明确「stopped 也 409，重建语义归调度 change」。本 delta 有意修订为停止即注销。已核实 seat-router HTTP 客户端不调用 start/stop，调度侧依赖的是 rounds/cancel 与身份状态存储；apply 时仍需在 PR 描述与 OpenSpec 归档说明中显式记录该冻结面变更，并跑 seat-router 全量测试确认无依赖。
- 排空时限与现场回合时长不匹配：300s 缺省对齐当前 `AGY_SHELL_ROUND_TIMEOUT_MS` 缺省；若现场存在更长回合，SIGTERM 路径会在 300s 后强停。缓解：超时仍完成子进程清理（不泄漏），未完成清单进日志；宽限公式写入 README，现场可经 `AGENT_SHUTDOWN_DRAIN_TIMEOUT_MS` 与 deployment 同时调整。
- 镜像构建风险：tini 安装依赖 Debian 源在构建期可达（现有 agy-install 阶段已用 apt + curl，构建网络前提已存在）；若离线构建环境无 Debian 源，退路是复制 tini 静态二进制或改用 dumb-init 预下载层，任务中保留构建验证。
- 指标契约漂移：agy-shell/seat-agent 的 `jupiter_agy_*` 名字此前未注册，contracts METRIC_CATALOG 注释明确要求增补走 OpenSpec；本 change 统一注册，避免再次先写后补。

## Rollback（回滚，配置开关优先）

- #17 缓存隔离：回滚只需把 server.ts 的 cacheDir 传值撤为 undefined（代码级）；新缓存目录是新增目录，删除 `<identityRoot>/cache/` 不影响会话与凭据。无独立环境开关，因为旧行为本身是缺陷。
- #18 健康消费：seat-agent 侧快速拒绝由配置开关 `AGENT_HEALTH_GATE_ENABLED`（缺省 true）控制；置 false 后 rounds 不再读缓存健康拦截，退回仅由 agy-shell breaker 拒绝；`/healthz` 新增字段为追加字段，无需回滚 agy-shell。
- #19 写入容错：纯缺陷修复，无开关；回滚即还原 vendor 文件（不建议，异常路径只会更少保护）。
- #20 图像：翻译与 400 为新行为；如需紧急停用，可在翻译入口加 `AGY_IMAGE_INPUT_ENABLED`（缺省 true）开关，关闭后保留旧的静默忽略行为并在响应/日志标记 image_dropped（该开关在 tasks 中列为可选，评审可删）。错误码注册条目保留不影响其他服务。
- #22 工具 TTL：`AGY_SHELL_TOOL_PENDING_TTL_MS` 调大到覆盖现场最长工具间隔即等价停用强制取消；不提供 0 禁用。
- #24 清理：`AGY_SHELL_TRAJECTORY_RETENTION_DAYS` 调大（如 36500）等价停用删除；定时任务与指标仍运行。需要完全停用时设 `AGY_SHELL_TRAJECTORY_CLEANUP_ENABLED=false`（缺省 true，任务包含该开关）。
- #26 上限：`AGENT_MAX_INSTANCES` 调大到 10000 等价关闭上限；注册表删除是语义修复，回滚需还原代码与 internal-api.md。
- #27 init：Dockerfile 改动回滚到 `CMD ["node","dist/main.js"]` 即可恢复旧镜像行为，无运行时状态。
- #28 路径校验：显式路径校验为 fail-fast；若现场路径确有特殊情况，裸名 + PATH 是已保留的合法退路，不提供「显式路径不校验」开关。
- #29 SIGTERM 排空：`AGENT_SHUTDOWN_DRAIN_ENABLED=false`（缺省 true）时退回当前「停 reaper + app.close + exit」的旧信号行为（旧行为不杀子进程，仅作紧急回退）；排空等待时限可经配置调整。
- 数据回滚：本 change 不做数据库 schema 变更；清理任务删除的过期 `.db` 文件不可恢复，故保留期缺省 14 天且只删 mtime 过期文件，首次启用前可先以 `AGY_SHELL_TRAJECTORY_CLEANUP_DRY_RUN=true`（任务包含的 dry-run 开关）观察待删清单。
