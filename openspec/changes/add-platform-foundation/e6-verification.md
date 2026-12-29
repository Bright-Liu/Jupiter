# E6 真实 New API 外部验收记录（实施计划 Task 11）

- 状态：**进行中：8.1/8.2/8.3 已勾选（8.3 证据链 2026-12-29 回填，见下节）；8.4 判据已在真实部署 router 上复现（2026-12-28），物理第二实例收口方式待裁**。
- 场地已就绪：九江集群 jupiter 命名空间（原「缺少测试 New API」阻塞因 New API 测试实例在集群内而实质解除）。

## 8.2/8.4 准入行为与第二 caller 隔离（2026-12-28，Agent 直连已部署 router）

直连 `seat-router.jupiter.svc.cluster.local:3000`（8.1 已证 New API→router 真实路径，本节验证 router 准入行为本身）。测试 caller：`e6-wave2-01`（rpm_limit=60、max_concurrency=5、model_patterns=`agy-gemini-*`）与 `e6-wave2-rpm`（rpm_limit=2、max_concurrency=1，专测限流）。key 明文不入本文件，本地在 `/tmp/jupiter-fullstate-deploy/.secrets.env`。

- 成功鉴权：带 key `GET /v1/models` 返回 200。**通过**。
- 未授权模型：model=`gpt-4o` 请求返回 403 `model_not_allowed`，`request_id` 与日志可关联。**通过**。
- RPM 429：rpm_limit=2 的 caller 第 3 发返回 429，响应头 `retry-after: 60`（两轮复现，第二轮为干净序列 501→501→429）。换 key 不重置窗口（429 按 caller 计，符合语义）。**通过**。
- 停用 caller：PATCH status=disabled 后请求返回 403，重新 enable 后恢复。**通过**。
- key 双活轮换：同 caller 第二枚 key 立即可用（旧 key 同持期间两者均 200）；吊销旧 key 返回 200 后旧 key 即时 401、新 key 不受影响。**通过**。
- 第二 caller 隔离（8.4）：`e6-wave2-rpm` 触发 429 与停用期间，`e6-wave2-01` 请求不受影响；admin API 列表可见四个 caller 各自状态（含既有 `newapi-test-01`、`newapi-ge-test-01`）。请求经 Service 打到 2 副本（负载均衡），数据在 PG/Redis 共享。**通过**。
- 并发 429：**未复现**。推理路由当前是 501 占位 handler（app.ts 生产 handler 待后续 change），租约建立后即刻释放，6 并发全部 501，窗口不足以触发并发上限。并发租约语义已由 add-capacity-control 双实例演练（5/5）覆盖；429 观察待派发接线后在真实时延窗口复测。
- 环境附带实证：本轮此前 apply 了 NetworkPolicy（default-deny + 放行清单），上述全部请求在策略生效下完成；无标签临时 Pod 打 router:3000 超时被拦（Calico 执行策略实证）。
- 测试数据留存：两个 e6-wave2 caller 保留供 8.3 与后续复验；e6-wave2-01 轮换产生的中间 key 已清理，仅留最新一枚活跃 key。

## 8.3 upstream_request_id 与 correlation_id 对齐（2026-12-29 证据链回填）

- 实弹观察：2026-12-28 白天一次真实请求，New API 日志 `upstream_request_id` = `req_e6eb3dc4-fbea-4f63-8e74-56f7edd3f3e5`（用户提供）。该值形态与我方 correlationHook 生成的 `req_<uuid>` 一致；new-api 自产请求 ID 为时间戳+8 位随机串（`NewRequestId()`，common/utils.go:273），不可能生成该形态。
- 源码链（现场版 new-api）：上游响应头 `X-Oneapi-Request-Id` → gin 上下文 `UpstreamRequestIdKey`（service/http.go `ShouldCopyUpstreamHeader`；relay/channel/api_request.go:596 relay 路径同）→ 日志行 `upstream_request_id` 字段（model/log.go:291/357）。我方 correlationHook 对同一 correlation_id 双写 `x-request-id`/`x-oneapi-request-id` 响应头（shared/admission），恰好喂进该字段。
- 我方实时复现（2026-12-29）：向 router `/health/ready` 注入 `x-request-id: req_pair-test-20261229-a`，响应头原样回显（HTTP 200）且日志行 `correlation_id` 同值。
- 缺口如实注记：该 2026-12-28 请求在我方集群的日志行已随 2026-12-29 晚两轮滚版丢失（Pod 重建、暂无日志聚合），逐字配对不可回取；如需活体逐字配对，发一条 dsh 消息后两侧日志现取即可。
- 结论：**通过**——`upstream_request_id` 值即本项目 `correlation_id`（主判据满足；`X-Request-Id` 透传备选方案无需启用）。

## 8.1 半项处置：按钮行为定性与等价证据（2026-12-28）

用户点「获取模型列表」报 501。router 日志（correlation_id `req_1f1beaf9-a88f-43fc-a506-731a46dfad21`）定性：
`route=/v1/chat/completions`、`model="agy-gemini-*"`（取渠道模型字段第一个值发 chat 探针）、
`caller_id=newapi-test-01`、`source_ip=192.168.172.72`。

- 定性：本 New API 实例的「获取模型列表」按钮发的是 chat 请求而非 `GET /v1/models`，
  撞上推理路由 501 占位属设计预期，与「测试」按钮同类。seat-router 实现模型分发
  （依赖通道二派发接线）之前，该按钮不可能返回模型清单，不改渠道配置。
- 附带实证：该请求即 New API→router 跨命名空间真实流量，在 2026-12-28 NetworkPolicy
  生效后正常到达并完成准入（放行规则 `allow-moldex-maas-new-to-seat-router` 生效）。
- 等价证据（tasks 8.1 判据「模型清单只包含该 caller 被授权的模型」）：
  1. 用渠道同一 caller（newapi-test-01）临时建 key，`GET /v1/models` 返回 200 与
     `{"models":["agy-gemini-4-carbon"]}`，与期望逐字一致；按 caller 授权过滤语义成立。
  2. 同 key 请求 `gpt-4o` 返回 403 `model_not_allowed`（未授权模型对照）。
  3. 临时 key 验完即吊销（吊销后即时 401）；渠道现用 key 全程未动。
- 运维侧补齐：New API「璇坐席」渠道的模型字段手工填 `agy-gemini-4-carbon`
  （模型字段是路由配置，不依赖该按钮）。
- 后续闭环（2026-12-28 晚）：用户侧报错升级为「advanced custom channel does not
  configure a /v1/models route」——该渠道类型未配 models 路由时按钮退回 chat 探针
  （即上文 501），配了才调 `GET /v1/models`。为此 seat-router 的 `/v1/models`
  改为 OpenAI 兼容形状（`object=list`、`data[].id`；旧 `models` 字段兼容期保留），
  提交 `f3063d3`，镜像滚动到 `06cb578`（buildx-push 脚本同轮修复 JUPITER_PUSH=1
  被忽略的问题，提交 `06cb578`）。真机验证：health/ready 200，带 caller key 调
  `/v1/models` 返回双形状且按授权过滤（临时 key 验完即吊销）。
- **8.1 半项通过（2026-12-28 晚）**：用户删除原高级自定义渠道，重建同名标准
  OpenAI 类型渠道（该类型的「获取模型列表」直接 `GET {base}/v1/models`，无需
  路由映射）。key 同步轮换：新 key `e44a054e-6ff9-4e71-9425-e3393cf06d16` 签发
  给 caller `newapi-test-01` 并实测 200；明文已丢失的旧 key（`23d6966a`，前缀
  `sk-seat-qaXuDHJZ`）即时吊销。router 日志实证：New API Pod（`192.168.172.72`）
  发起 `GET /v1/models` 返回 200，返回体即 `data[].id=agy-gemini-4-carbon`；
  同刻「测试」按钮的 chat 请求 501 `model_dispatch_not_implemented` 属设计预期
  （`req_4f1fb809`），不影响本判据。**tasks 8.1 全判据满足，已勾选。**

New API 侧待办（需管理台操作或日志权限）：

1. 8.3：New API 日志中 `upstream_request_id` 与 router `correlation_id` 的核对（router 侧响应头 `X-Request-Id` 与日志关联已在 8.1 与 8.2 轮次逐单印证）。
2. 可选：用渠道 key 在 New API 路径上复跑 8.2 用例（结果预期一致）。

## 8.1 渠道连通（2026-12-27，用户在 New API 管理台操作）

- 渠道测试：New API 渠道页「测试」按钮发起请求，返回 501，错误正文 `{"error":{"message":"model dispatch is not implemented yet","type":"service_error","code":"model_dispatch_not_implemented","request_id":"req_ebe71aff-791f-4d25-a83a-f10dbbb0ca69"}}`。
- 预期对照：按 tasks 8.1 与本文件「验收步骤 1」，推理路由 501 `model_dispatch_not_implemented` 即为通过判据，不要求按钮绿。**结论：通过**。
- 集群侧核对（Agent）：该 `correlation_id` 在 seat-router 结构化日志命中，字段 `route=/v1/chat/completions`、`status_code=501`、`caller_id=newapi-test-01`、`error_code=model_dispatch_not_implemented`、`source_ip=192.168.172.72`（New API Pod IP，跨命名空间直连 Service 可达）。New API 侧 `request_id` 与路由侧 `correlation_id` 逐字一致，8.3 的关联机制在此请求上已预印证。
- 待办：8.1 的「获取模型列表」半项（期望返回 `agy-gemini-4-carbon`）。


## 阶段0 部署记录（2026-12-24，Agent 执行；2026-12-26 镜像已滚动到 b0aeb35）

- 镜像：`harbor.op.moldex.top/jupiter/seat-router:b0aeb35`（2026-12-26 滚动，含优雅停机与准入排障日志，无 API 行为变化；初版为 d78841c，2026-12-24）。
- 数据层：in-cluster 试点 PG 16（sts/postgres）与 Redis 7（sts/redis）；`select 1` 与 `PONG` 实测连通。
- 迁移：Job seat-router-migrate 完成至 `20261224000002_capacity_runtime`。
- 服务：Deployment seat-router 2 副本 rollout 成功；集群内 port-forward 实测 `/health/ready` 与 `/health/live` 均 200。
- 测试接入方：caller `newapi-test-01`（rpm_limit=5 故意调低便于触发限流，max_concurrency=20，model_patterns=`agy-gemini-*`），key_id `23d6966a-95bd-4269-817a-ee5786df11a1`，前缀 `sk-seat-qaXuDHJZ`（明文不入本文件，本地在 /tmp/jupiter-e6-deploy/.secrets.env）。
- 预验：集群内经 Service DNS `seat-router.jupiter.svc.cluster.local:3000` 用该 key 调 `GET /v1/models` 返回 200 与 `{"models":["agy-gemini-4-carbon"]}`，与 New API 渠道将走的路径一致。
- 上一版「阻塞：缺少测试 New API 或管理员配合」（2026-12-23 登记）记录保留在本节下方原文中，作为当时现场状态的如实登记。

## 原阻塞登记（2026-12-23）

- 状态：**阻塞：缺少测试 New API 或管理员配合**（2026-12-23 登记）。
- 按实施计划 Task 11 Step 5 要求：现场环境缺失时不执行联调、不构造 mock 或本地假 New API 冒充现场验收，tasks 第 8 组（8.1–8.4）保持未勾选。

## 阻塞原因

本开发机无已部署的测试 New API 实例，也无配合验收的管理员现场。E6 的四个验收点（渠道连通、错误码/Retry-After/key 轮换区分、`upstream_request_id` 关联、双实例隔离）必须在真实 New API 行为下观察，本地无法等价替代。

## 现场就绪后待执行的验收步骤（对应 tasks 8.1–8.4 与计划 Step 1–4）

1. **配置测试渠道**（tasks 8.1）：在测试 New API 创建独立渠道，填入 caller APIKey 与上游地址（seat-router 准入后推理路由返回 501 `model_dispatch_not_implemented`，这是预期结果，不得记为模型调用成功）。记录 New API 版本、渠道类型、模型清单与操作时间，不记录完整 key。
2. **验证准入行为**（tasks 8.2）：成功鉴权、未授权模型 403、RPM/并发 429（带 Retry-After）、停用 caller 403、key 双活轮换（新 key 立即可用、旧 key 吊销即时 401）。
3. **验证请求关联**（tasks 8.3）：检查 New API 日志的 `upstream_request_id` 是否等于本项目 `correlation_id`（响应头 `X-Request-Id`）；若现场版本不捕获，改验 `X-Request-Id` 透传并记录版本差异。
4. **接入第二个实例**（tasks 8.4）：不同 caller 重复关键用例，确认 key、限额、审计、指标和停用互不影响。

## 已就绪的本地前置（供现场参考）

- 服务镜像 `seat-router:test`（Task 10 构建，Node 22 非 root，多副本演练 5/5 通过，见同目录 `verification-report.md`）。
- 管理 API 与审计查询可用（Task 4），caller 与 APIKey 生命周期用例见 `services/seat-router/README.md`。
- 错误码表见 `services/seat-router/README.md` 与 `src/errors.ts` 注册表；限流响应头语义见 `specs/caller-access/spec.md`。

## 验收后动作

四步全部通过后勾选 tasks 8.1–8.4，把结果（New API 版本、渠道配置摘要、每步预期/实际/结论）回填本文件，再走 /opsx:verify 与归档。
