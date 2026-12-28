# Proposal

> ✅ **立项评审通过（2026-12-28，受用户委托代评）**：四工件经独立评审并完成 P1 修订（结论见本目录 review-notes.md）。实施放行：巡检自动化/子代理可创建 worktree 实施本 change，但必须遵守——任务内 BLOCKED-ON-USER/BLOCKED-ON-现场/烧额度与真实凭据项仍是硬门不得绕过；真实外部调用一律 mock；同文件串行合并纪律照 proposal 执行；绝不 git push。

## Why

`agy-runtime` 主 spec（2026-12-23 归档）要求暴露进程启动失败、健康失败、回合耗时、取消、MCP 超时、用量缺失与 RSS 指标，并要求健康聚合、强制停止、优雅排空与身份隔离。2026-12-25 评审 P1-B 组 #16–#29 复核发现，两个服务在生产面上仍有 13 项缺口：部分要求完全未落地（seat-agent `/metrics` 缺失、镜像无 init、轨迹库无清理、图像被静默丢弃），部分已写代码但语义不闭合（`/healthz` 恒 `ok:true`、停止后注册表不清理、SIGTERM 只关 HTTP 不排空不杀子进程），另有一项真机验证（#16）被 add-seat-dispatch 4.2/5.1 的同一现场轮次阻塞。

这些缺口不影响 fake-agy 离线单测全绿的现状，但会在九江真机多身份、长回合、异常进程与节点退场时直接表现为：多身份共享缓存串目录、熔断后仍被探活标健康、管道破裂击穿进程、图片静默丢失、伪造工具结果注入 harness 指令、挂起工具回合永久占槽、旧会话库无限堆积、指标无采集端点、实例数无上限且停止后无法重建、容器残留僵尸进程、SIGTERM 后 360 秒硬等。

本 change 只做生产健壮性收口，不新增分发能力，不改变已归档的七态状态机与台账事件结构。

## What Changes

### A. agy-shell（`services/agy-shell/`）

- #17 模型目录缓存按身份隔离：`src/server.ts` 中 `new AgyModelCatalog({ cacheDir: undefined })` 改为从 `AGY_SHELL_IDENTITY_ROOT` 派生每身份缓存目录（`<identityRoot>/cache/model-catalog/`），消除多身份共享 `~/.dsh/cache/dsh-agy-native-catalog.json`。
- #18 健康熔断语义：`/healthz` 的 `ok` 改为反映 `ChannelBreaker` 冻结/冷却状态（HTTP 仍 200），保留 breaker 快照；seat-agent 侧消费见 B 组。
- #19 JSON-RPC 写入容错：`src/vendor/acp-client.ts` 四个 `#writeJsonRpc` 调用点（取消、权限响应、未支持方法响应、请求帧）统一在写入边界捕获异常并归类为传输失败，复用既有 fatal-close 与 pending reject，不击穿进程。
- #20 图像输入：`src/openai-translate.ts` 把 user 消息的 `image_url`（仅白名单 data URI；远程 http(s) URL 一律返回 400 并注明抓取与 SSRF 防护归 add-multimodal-image-input）翻译为 vendor 图像块；不支持的 MIME/非法 data URI 返回 400 与新错误码 `image_input_unsupported`，错误码经 shared/contracts 扩展登记并同步 seat-router 一致性测试。
- #21 工具结果防注入：`src/vendor/session-sync.ts` 工具结果回灌（`<tool_result id=...>`）补属性转义与正文分隔/转义，使工具输出无法伪造闭合标签或 harness 指令。
- #22 挂起工具回合独立 TTL：`src/vendor/worker-pool.ts` + `mcp-bridge.ts` 为等待工具续接的挂起回合增加独立 TTL（`AGY_SHELL_TOOL_PENDING_TTL_MS`，缺省 600000ms），到期取消挂起调用与 ACP prompt、释放槽位并计 `jupiter_agy_mcp_timeouts_total`。
- #23 人设清洗作用域回归：复核 `cleanSystemPromptText` 仅作用于 `trajectory-db.ts` 回放拼接与 `session-sync.ts` 增量拼接的内部副本；现状不篡改租户原始 system，任务以回归测试固定该作用域。
- #24 轨迹库保留清理：`src/vendor/trajectory-db.ts` 新增按保留期（`AGY_SHELL_TRAJECTORY_RETENTION_DAYS`，缺省 14 天）与 mtime 清理 `conversations/` 旧 `.db/.db-wal/.db-shm` 的任务，启动清扫 + 周期执行，暴露 `jupiter_agy_trajectory_files_deleted_total`。
- #16 真机验证（非代码）：轨迹库实际落盘路径与重启多轮验证标 BLOCKED-ON-九江现场，搭 add-seat-dispatch 4.2/5.1 同一现场轮次执行，不重复真机动作。

### B. seat-agent（`services/seat-agent/`）

- #25 指标端点：新增 `GET /metrics`，Prometheus 文本格式，聚合进程内 `src/metrics.ts` 与各实例 agy-shell 回环 `/internal/metrics` 快照，覆盖启动失败/健康失败/回合耗时/取消/MCP 超时/用量缺失/RSS 七类信号；agy 系列指标名补登记进 `shared/contracts` METRIC_CATALOG。
- #18 健康聚合消费：周期轮询消费 agy-shell `/healthz` 的 `ok:false` 熔断态，聚合面输出 degraded 身份与原因，rounds 转发前对熔断实例快速 503（agy-shell breaker 仍是最终裁决）。
- #26 实例上限与停止语义：config 新增 `AGENT_MAX_INSTANCES`（缺省 4），超限 start 返回 503 `instance_limit_reached`；实例 stop 完成后从 `InstanceRegistry` 删除并释放名额，允许同 identityId 重新 start；stop 路由的「不支持 stop」分支改为明确的 501 `stop_not_supported`；同步更新冻结文档 `services/seat-agent/docs/internal-api.md` 与契约测试。
- #27 容器 init：`services/seat-agent/Dockerfile` 运行层在 `USER node` 前 apt 安装 tini，改为 ENTRYPOINT tini + CMD node，回收僵尸子进程并转发 SIGTERM。
- #28 配置校验：`src/config.ts` 校验 `AGY_AGENT_AGY_BIN`，含路径分隔符的显式路径必须存在且可执行，否则 ConfigError fail-fast；裸名允许 PATH 查找但记录解析结果；SHA-256 收据校验保持不变。
- #29 SIGTERM 排空：`src/main.ts` 把现有「停 reaper + 关 HTTP」的轻量信号处理替换为完整排空编排（拒新回合 → 有界等待在途 → stop 全部实例杀子进程 → 关 HTTP → 退出），新增 `AGENT_SHUTDOWN_DRAIN_TIMEOUT_MS`（缺省 300000ms）；`deploy/k8s/seat-agent.yaml` 注释与 `deploy/k8s/README.md` 写清 10s preStop + 300s 排空 + 约 7s 停止预算 < 360s 宽限的关系。

## 不在范围

- 渠道二真实分发与九江冒烟本身：归 `add-seat-dispatch`（其 4.2/4.3/4.4/5.1 未完成，本 change 的真机项搭车同现场，不代替其验收）。
- 台账事件生产入库与 LedgerSink 落库：归 `complete-ledger-pipeline`。该 change 会修改 agy-shell 的 sink 接线，与本 change 在 `services/agy-shell/src/server.ts`、`ledger-sink.ts` 可能相交，合并 MUST 串行协调，后合并方 rebase 并复跑单测。
- 镜像 digest 固定、fixtures 清理与交付基线：归 `harden-delivery-baseline`，本 change 不处理镜像摘要升级与测试夹具删减。
- 图像之外的多模态能力（音频、生图、多图编排、视觉模型选择）：归 `add-multimodal-image-input`。本 change 只做 `openai-translate.ts` 对单条 `image_url` 输入的翻译与 400 拒绝语义；该 change 目前仅有脚手架，更大的多模态账由其承接，两者合并时以本 change 的错误码与翻译入口为基础协调。
- 七态状态机改造、熔断策略参数调优、调度侧候选过滤：本 change 不新增状态、不改 `instance-state.ts` 合法边、不改 seat-router 调度逻辑。
- 控制台页面与看板：指标端点只提供采集面，Grafana/控制台展示归各观测/控制台 change。
- 轨迹库 schema 迁移与历史会话内容修复：只做文件级过期清理，不改数据库结构。

## Capabilities

### Modified Capabilities

- `agy-runtime`: 在已归档的「agy-shell 回合执行、会话同步与用量、身份目录隔离、版本固定、seat-agent 生命周期、优雅排空、台账与可观测性」需求面上新增 13 条 ADDED 需求：身份隔离的模型缓存、健康熔断字段语义与聚合消费、JSON-RPC 写入容错、图像输入翻译与拒绝、工具结果防注入、清洗作用域固定、挂起工具回合 TTL、轨迹保留清理、seat-agent `/metrics` 端点、每 Pod 实例上限与停止注销、容器 init、agy 路径配置校验、SIGTERM 排空编排。不删除、不重写已归档需求；其中「停止后注销重建」是对已归档内部接口冻结语义的有意修订，以本 delta 为准并同步 internal-api.md。

## Impact

- 代码目录：`services/agy-shell/`（server.ts、openai-translate.ts、vendor/acp-client.ts、vendor/session-sync.ts、vendor/worker-pool.ts、vendor/mcp-bridge.ts、vendor/trajectory-db.ts、config.ts、metrics.ts 及对应 test/unit）、`services/seat-agent/`（server.ts、config.ts、main.ts、instance.ts、metrics.ts、新增 metrics 渲染、Dockerfile、docs/internal-api.md 及 test/unit、test/process）。
- 共享契约：`shared/contracts/src/error-codes.ts` 新增可用码 `image_input_unsupported`（400、retry none、channel2）；`shared/contracts/src/metrics.ts` 登记 agy 运行时指标名；因错误码一致性测试要求非 draft 码与 `services/seat-router/src/errors.ts` 联合类型逐项相等，同一 apply 内还需在该文件补 `image_input_unsupported` 联合成员与 400 状态映射（seat-router 暂不产生该码，仅保持契约测试闭合）。
- 部署：`deploy/k8s/seat-agent.yaml` 仅注释/宽限说明可能更新；该文件与 `add-seat-dispatch` 的 4.3/4.4 同文件串行，合并顺序建议本 change 的部署注释改动在 add-seat-dispatch 现场应用前后分别 rebase，避免覆盖其 Secret/镜像占位修订。
- 配置开关与回滚：每项新行为尽量带环境开关或缺省值回退（TTL、保留天数、上限、排空时限、缓存目录），回滚方式见 design.md「回滚」。
- 真机依赖：#16 与 #29 的宽限实测 BLOCKED-ON-九江现场，与 add-seat-dispatch 4.2（现场前置）/5.1（真实回合）同一轮操作，避免重复登录与烧额度；未获用户批准前不执行任何真机动作。
- 测试：两个服务均使用 vitest（`npm test`），seat-agent 另有 `test:process`（vitest.process.config.ts）；契约包用自带 vitest。不引入 node:test 新栈。
