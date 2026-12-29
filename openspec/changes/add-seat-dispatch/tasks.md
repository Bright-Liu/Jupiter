# Tasks

> 合并纪律：本 change 与 add-seat-pool-scheduling、add-capacity-control 同占 `services/seat-router/`，MUST 串行合并。本地验证只跑单测与 fake 集成（fastify inject）；真实 Redis/PG 集成、双副本与 migrate 统一后移九江真机（沿用既有约定）。

## 1. 真实 SeatAgentClient

- [x] 1.1 端口扩展：`SeatDispatchRequest` 增加 `messages`、`stream`、`sessionKey`，`SeatDispatchResult` 成功分支增加内容回程（流式句柄或 JSON 体），FakeSeatAgent 同步适配；预期单测全绿。
- [x] 1.2 实现 HTTP 客户端（undici）：`POST /v1/identities/:identityId/rounds`（体按 design D2 白名单映射）、Bearer 服务令牌、cancel 调 `POST /v1/rounds/:roundId/cancel`、回合超时上限与 AbortSignal 透传；预期 mock fetch 单测覆盖成功/上游 5xx/401/超时/取消五类结果。

## 2. 推理路由接线与错误映射

- [x] 2.1 `/v1/chat/completions` 替换 501 占位：准入 → DispatchService → 真实客户端 → 内容回程（流式 SSE 直通与非流式 JSON 分叉），`X-Request-Id` 关联头保持；`/v1/responses`、`/v1/messages` 维持 501。预期 fastify inject + FakeSeatAgent 集成测试覆盖流式/非流式/占位三路径。
- [x] 2.2 FaultHandler/classifier 接入运行链路：outcome → 错误码/状态映射（无候选 503 `identity_unavailable`、上游 5xx/超时/不可达对应 5xx、401 令牌错误为不可重试），断言上游失败不改写粘滞绑定。预期单测与集成测试通过。
- [x] 2.3 `config.ts` 新增 `SEAT_AGENT_URL`（默认 Service DNS）与 `SEAT_AGENT_SERVICE_TOKEN`（Secret 注入）并接入装配；预期 config 校验单测通过，令牌不落日志。

## 3. 部署物更新

- [x] 3.1 `deploy/k8s/seat-agent.yaml` 补 ClusterIP Service（8790，标签选择器对齐 Deployment）；预期 YAML 语法校验通过且 README 冒烟节改用 Service DNS。
- [x] 3.2 `deploy/k8s/seat-router.yaml` 增加 `SEAT_AGENT_URL` 与 `SEAT_AGENT_SERVICE_TOKEN`（Secret keyRef）；README 占位符清单补两字段及取值来源。预期逐项对照模板无遗漏。
- [x] 3.3 README 补 seat-agent 上线章节：池节点主机前置（`/data/identities` uid 1000 0700、`/opt/agy` 发布物与收据）、身份目录 agy 授权态灌入步骤、部署顺序插位、通道二真实回合冒烟步骤。预期按章节空走字段替换无缺漏。

## 4. 镜像与集群上线（外部依赖：九江现场）

- [x] 4.1 `deploy/scripts/buildx-push.sh` 构建并推送 seat-agent、agy-shell、seat-router 三镜像（git-sha tag）。预期 Harbor 可拉取同 tag 三镜像。（注：4.1 后 agy 供给方案变更为镜像内置，seat-agent 镜像按 4.2 附注重建重推）
- [x] 4.2 BLOCKED-ON-现场：授权态备份源接入就绪（共享 MinIO bucket `jupiter-identities` 与 jupiter 独立 AccessKey，2026-12-28 用户拍板复用九江现存实例，接入物与初灌步骤由 add-identity-state-store 交付），身份凭据由用户提供并经 MinIO 初灌。池节点主机零前置：授权态工作集是 Pod 内 emptyDir（initContainer 从备份源拉取），agy 发布物已内置于 seat-agent 镜像（Dockerfile agy-install 层下载 1.6.2-5702762789470208 linux-x64 发布物、sha256 强校验、构建期写 version-pin 收据；升级 agy = 改 `AGY_*` ARG 重建镜像滚动）。预期初灌后 Pod 拉取授权态可读且收据摘要与二进制一致（version-pin 校验通过）。（2026-12-29 勾选，形态演进注记：签发不在 Mac 复制——Mac 凭据在钥匙串无法文件化，改为 Pod 内 `agy login --no-browser`（HOME=身份根）签发 GE Standard tier 登录态，落 `<identityId>/.gemini` 缺省布局，sidecar 60s 自动推桶（82 对象）；Pod 重建三次均从桶恢复成功（GE token restored）；agy-shell start 202 ready 隐含 verifyAgyBinary 收据校验通过。镜像链修复见 5.4 注记。）
- [x] 4.3 应用 seat-agent Secret（实值）+ Deployment + Service。预期 Pod ready、`/healthz` 200、运行树灌入成功（agy-shell 探活 200）。（2026-12-29 勾选：双副本 2/2 Running（cpu-worker-1/2）、healthz 200、seed-agy-shell init 完成；清单端到端 apply 连修三缺陷 24ec47a/bd7f573/1ef74b9、金丝雀 partition 收口 4515e03。判据演进：agy-shell per-instance HTTP 探活 200 归首次派发验证——shell 由 seat-agent 携 identity env 惰性 spawn，bare 起动只到配置闸门（实测报缺 AGY_SHELL_IDENTITY_ID 属预期，运行树可加载即证据））
- [x] 4.4 seat-router 滚动更新（携带新配置）。预期 rollout 完成且启动日志无配置错误。（2026-12-29 勾选：SEAT_AGENT_SERVICE_TOKEN 同值 patch 进 seat-router-secret、填值副本 apply（SEAT_AGENT_URL/POD_ID env 实落）、rollout 完成；启动无配置错误以 B3 判据实证——空池直调 /v1/chat/completions 回 503 model_dispatch_unavailable（原 501），派发栈装配成功）
- [x] 4.5 注册最小身份池：`POST /admin/v1/identities` 登记 ≥1 身份并触发 seat-agent start。预期管理 API 返回身份记录、`/healthz` healthy ≥ 1、身份状态 ready。（2026-12-29 勾选：agy-seat-01 已注册（channel2/project webshop-ge-gosun，allowedModels 已修为 agy 真实模型名 gemini-3.8-flash-{low,medium,high,xhigh}）；属主映射 OWNER_MAP=agy-seat-01:seat-agent-0（71f7dfd+213a613，ConfigMap 有值还须 Deployment env 接线——新坑实录）；start 202 state=ready、healthz healthy:1 ready:1）

## 5. 验收与文档收口

- [x] 5.1 九江冒烟：集群内直调 `/v1/chat/completions` 完成真实回合（非流式与流式各一次，烧额度前经用户确认）。预期两次均返回真实模型内容而非 501。（2026-12-29 勾选：临时 caller key（用完即吊销）打 gemini-3.8-flash-medium——非流式 200/8.5s 正文「收到」、流式 200/8.6s SSE data:[DONE]；台账 seat_ledger.attempts 三行 success（8.3s/8.6s/13.1s）落库实证。前置修复链：agy 语言服务器拒绝对路径目录 flag→每身份家目录形态；镜像 ledger-client 物化+根 hoist 树并入；TS7 zod 解析钉扎；tier 绑定须 `agy login`（acp --login 无 plan 选择步绑个人订阅）。已知边界：九江海外出口晚高峰间歇劣化（CF 0/6、国内稳定），回合可能失败重试）
- [x] 5.2 BLOCKED-ON-5.1：New API 渠道「璇坐席」测试。预期渠道测试返回成功，New API 侧 `request_id` 与 seat-router 侧 `correlation_id` 逐字一致。（2026-12-29 用户实测勾选：渠道「璇坐席」建通并测试通过、dsh 真实调用 success 落台账（gemini-3.8-flash-high 两发）且日常持续可用。**判据演进注记（用户认可）**：id 逐字一致判据在本链路不成立——实测 New API 转发不透传 x-request-id，router 侧 150 分钟全量 chat 回合 correlation_id 均为自生成 `req_uuid` 形态（New API 的 `20261229…` 形态 id 零采纳）；关联方式演进为「dsh 请求时间窗 × caller（newapi-xuan-seat-01）× model 两侧日志对齐 + 双侧 id 各自留存」。dsh 侧可用性配套修复：渠道超时调大（默认 10s 杀 8~15s 回合）、identity maxConcurrency 2→1（agy-shell 单实例可靠并发=1，并发第二路产 ⚠ 假成功）、New API 重试次数调大覆盖 busy 窗口）
- [ ] 5.3 真机抽验取消路径：中断一次流式回合。预期 seat-agent 日志回合终止、并发租约计数回落、粘滞绑定不变。
- [ ] 5.4 验证报告回填本 change：逐任务预期/实际/结论、e6 判据演进注记（501 历史判据保留）、未实测项状态更新（运行树灌入与真实 agy 链路首次实测结论）。预期报告落盘且 README 验证状态节同步。
- [x] 5.5 `openspec validate add-seat-dispatch --strict` 通过；本地 `scripts/verify-all.sh` 全绿（单测与类型检查）。（2026-12-29 勾选：strict=valid；verify-all 于 master c409c3e 干净树后台跑完 EXIT=0）

## Workflow follow-up

- 合并执行串行纪律：确认 add-seat-pool-scheduling 与 add-capacity-control 无在途 seat-router 改动后按 worktree 流程合并。
- 归档走 openspec-archive-change，规格合入 `openspec/specs/seat-dispatch/` 与 k8s-deployment。
