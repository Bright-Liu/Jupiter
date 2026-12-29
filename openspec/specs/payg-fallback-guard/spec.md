# payg-fallback-guard Specification

## Purpose
为 Jupiter 增加官方 Gemini API（族一 A，Gemini Developer API 与 Vertex AI 平台 API）付费兜底的行为契约：在坐席池耗尽、限流、条款拒绝或超时后，仅当全局开关、caller 显式分组授权与预算闸门同时通过时，才允许发起单次、可审计、带用量归属的付费调用；默认配置必须保持零付费流量，并提供预算硬停、kill switch、密钥保护与 GCP 对账所需的台账和指标。

## Requirements

### Requirement: 默认安全姿态与零付费流量

系统 SHALL 以 `PAYG_FALLBACK_ENABLED` 默认 false 为启动缺省；全局开关、caller 显式授权或预算策略任一缺失时，MUST NOT 向 `generativelanguage.googleapis.com` 或 `aiplatform.googleapis.com` 发起任何请求。池耗尽、上游 429/403、超时的默认行为 MUST 保持既有 429/502/503/504 拒绝语义。全部自动化测试 MUST 以 fake provider 断言默认配置下付费端点请求数为零，部署模板 MUST 渲染开关默认 false。

#### Scenario: 全新部署默认无兜底

- **WHEN** 未设置 `PAYG_FALLBACK_ENABLED` 且 `payg_settings` 无启用行，坐席池耗尽
- **THEN** 返回既有 503 `model_dispatch_unavailable`，fake provider 收到 0 次调用

#### Scenario: 环境变量不能替代 caller 授权

- **WHEN** `PAYG_FALLBACK_ENABLED=true` 但 caller 未开启 fallback 或未绑定 policy
- **THEN** 仍按原池失败终态返回，provider 调用计数为 0

#### Scenario: 运行时关闭恢复零流量

- **WHEN** 管理员在运行时把 enabled 置为 false，随后发生池失败
- **THEN** 不尝试付费兜底且无需重新部署，响应保持既有错误码

### Requirement: 显式授权分组与 caller 字段

付费兜底 SHALL 采用全局开关、caller 显式授权、fallback policy 分组三重授权。caller 配置 SHALL 新增 `fallback_enabled`、`allowed_fallback_families`、`fallback_policy_id` 字段并经管理 API 与 OpenAPI 暴露；family 当前唯一合法值为 `official-api`，未知值 MUST 被拒绝。caller MUST 显式绑定启用中的 policy，MUST NOT 存在全 caller 默认允许的通配授权；policy 的 `allowed_models` 为空时 MUST 拒绝其全部兜底，模型匹配复用授权 pattern 语义。

#### Scenario: 显式授权放行

- **WHEN** caller `fallback_enabled=true`、family 含 `official-api`、绑定启用 policy 且模型命中 `allowed_models`
- **THEN** 授权判定通过并进入预算闸门

#### Scenario: 未授权拒绝

- **WHEN** 三字段任一缺失、policy 停用，或 family 不含 `official-api`
- **THEN** 按原池失败终态返回，不调用官方 provider

#### Scenario: 未知 family 写入被拒

- **WHEN** 管理 API 提交未登记的 family 或重复 family 值
- **THEN** 返回 400/422 校验错误且数据库保持不变

#### Scenario: 空模型列表拒绝

- **WHEN** policy `allowed_models` 为空数组，或请求模型不匹配任一 pattern
- **THEN** 不发起付费调用，按模型未授权或原池失败语义返回

### Requirement: 管理 API、两段确认与审计

系统 SHALL 提供 `/admin/v1/payg/settings`、`/policies`、`/policies/{policyId}`、`/budget`、`/kill-switch` 管理端点，admin 可写、ops 只读；所有写操作 MUST 落 `admin_audit`，记录 actor、actor_role、correlation_id、source_ip 与非敏感 before/after 快照。全局开关由 false 变 true 的请求 MUST 携带 `confirm_enable=true`，否则拒绝；控制台两段式确认是该字段的 UI 承接，UI 页面不在本 capability 交付。密钥与密钥哈希 MUST NOT 出现在请求体、审计行或响应体中。

#### Scenario: 启用开关留审计

- **WHEN** admin 携带 `confirm_enable=true` PATCH 启用全局开关
- **THEN** 返回 200 且审计行包含 `payg_settings_updated`、actor 与变更前后值

#### Scenario: 缺少确认字段拒绝

- **WHEN** 首次启用开关但请求未带 `confirm_enable`
- **THEN** 返回 400 `invalid_payg_confirm`，配置保持 false 且不产生启用审计行

#### Scenario: ops 角色只读

- **WHEN** ops 令牌调用任一 PAYG 写端点
- **THEN** 返回 403 `admin_forbidden`，配置不变

#### Scenario: 请求体携带密钥被拒

- **WHEN** PAYG 写请求体包含 `api_key`、`sa_json` 等密钥字段
- **THEN** 返回 422 拒绝，凭据只允许经部署 Secret 通道注入

### Requirement: 池失败后单次兜底状态机

兜底 SHALL 仅在原坐席尝试终态失败（池不可用、上游 429/403、超时）且响应头尚未写出时，由编排器在同一入站请求内触发恰好一次官方 API 调用；流式响应头写出后 MUST NOT 切换上游，客户端取消与 400 输入错误 MUST NOT 触发。系统 MUST NOT 在多个 key 或 project 间重试，provider 客户端 MUST 禁用自动重试；403 类别触发 SHALL 由 `policy.trigger_classes` 显式控制且默认不包含 `upstream_403`。每次尝试 MUST 可用 correlation_id 与独立 attempt 标识追溯。

#### Scenario: 池耗尽后单次兜底成功

- **WHEN** 原尝试抛出池不可用，授权与预算均通过
- **THEN** provider 恰好被调用一次，OpenAI 兼容响应经同一 sink 回程并带关联响应头

#### Scenario: 流式开始后不切换

- **WHEN** sink 已写出 200 响应头后上游中断或超时
- **THEN** 只截断当前流，不发起任何付费调用

#### Scenario: 官方失败不换密钥重试

- **WHEN** provider 返回 401/403/429/5xx
- **THEN** 仅发生一次调用并映射为脱敏错误回程，不尝试第二个 key 或 project

#### Scenario: 403 默认不兜底

- **WHEN** `trigger_classes` 未显式包含 `upstream_403` 且原尝试收到 403
- **THEN** 不进入付费兜底，既有 FaultHandler 处置与错误回程保持不变

### Requirement: 预算原子计数与硬停

系统 SHALL 在付费调用前经 Redis 原子闸门校验 policy 的日/月 token 与请求数上限，采用预留-结算保证多副本计数准确；达到 100% 上限后新兜底 MUST 在调用前拒绝并返回经契约登记的错误码 `payg_budget_exceeded`。用量 SHALL 在收到官方 `usageMetadata` 后按实际 `totalTokenCount` 结算，日/月窗口 SHALL 按 UTC 自动滚动。预算 Redis 不可用或闸门异常时 MUST fail closed，不发起付费调用。平台预算上限 MUST NOT 被表述为 GCP 官方账单金额。

#### Scenario: 预算内预留与结算

- **WHEN** 当前窗口用量低于上限且原子预留成功
- **THEN** 调用完成后按 `usageMetadata` 实际 token 结算并回补预留计数

#### Scenario: 达到上限硬停

- **WHEN** 预留判定显示本次调用将超过日或月 token/请求上限
- **THEN** 不调用 provider，返回 503 `payg_budget_exceeded` 并指明受限维度

#### Scenario: 跨副本并发准确

- **WHEN** 两个副本共用同一 Redis 并并发把同一 policy 打到上限
- **THEN** 原子预留保证在途加已结算不突破上限加单请求预留边界，被拒请求不调用 provider

#### Scenario: 预算存储故障 fail closed

- **WHEN** 预算 Lua/GET 操作抛出 Redis 错误
- **THEN** 拒绝兜底并返回 503 类存储不可用错误，不产生付费流量

### Requirement: 阈值告警与 kill switch

用量首次达到 policy 阈值（默认 80%）时系统 SHALL 产生按窗口去重的告警事件与指标，达到硬停时 MUST 产生 critical 信号。系统 SHALL 提供独立 kill switch，经 Redis 即时键加 PG 持久行生效；所有副本对新付费调用的停止传播 MUST 在 5 秒内（kill 键每请求强读，目标近实时），已在途的付费请求不强制撤回。开关与 kill 状态 SHALL 由 gauge 指标暴露；开关开启、预算接近、硬停、kill 四类告警规则需求 SHALL 交付 `add-observability-stack` 合并，本 capability 不声称规则文件已部署。

#### Scenario: 80% 阈值告警去重

- **WHEN** 日或月用量比首次越过 `alert_threshold_pct`
- **THEN** 产生一条 near_limit 事件与 `jupiter_payg_alerts_total` 增量，同窗口重复请求不重复告警

#### Scenario: kill switch 即时全停

- **WHEN** admin 写入 kill switch 并持久化
- **THEN** 传播窗口内全部副本拒绝新付费调用，已在途请求正常结束并结算

#### Scenario: 状态指标可抓取

- **WHEN** 抓取 seat-router `/metrics`
- **THEN** `jupiter_payg_enabled` 与 `jupiter_payg_kill_switch` 样本值等于当前运行时状态

#### Scenario: 告警规则需求可对接

- **WHEN** 监控 change 依据本 capability 编写 PAYG 规则
- **THEN** 四类规则所需指标名与标签均已在 contracts 指标目录登记

### Requirement: 官方 usage 入账与 family 归属

成功兜底 SHALL 把 `usageMetadata` 的 `promptTokenCount`、`candidatesTokenCount`、`thoughtsTokenCount`、`cachedContentTokenCount`、`totalTokenCount` 如实映射到台账 token 字段，并写 `family=official-api`、`fallback=true` 与官方 API 渠道事件变体（channel3），与通道一按次事件、通道二坐席池事件严格区分，且可按 family、fallback、caller 筛选。流式响应 SHALL 在末片返回 usage。缺失用量时 MUST 按契约缺失语义标记，MUST NOT 以零值伪造真实计量；提示词正文、员工邮箱、密钥等禁存字段对新事件同等拒收。每次付费调用 MUST 留下可与原池失败记录按 correlation_id 串联的独立事件。

#### Scenario: usage 如实入账

- **WHEN** 非流式或流式兜底成功且 `usageMetadata` 五字段齐备
- **THEN** 台账五个 token 字段与官方值一致，family、fallback 与 `quotatype=official-api-payg` 标记正确

#### Scenario: 流式末片携带 usage

- **WHEN** `stream=true` 的兜底调用成功
- **THEN** 回程 SSE 末片包含 OpenAI usage，台账记录同一组数值

#### Scenario: 缺失用量不伪造

- **WHEN** 官方成功响应缺少 `usageMetadata`
- **THEN** 事件按契约缺失或估算语义显式标记，不写零值冒充实测 token

#### Scenario: 禁存字段拒收

- **WHEN** 事件混入 `prompt_text`、`new_api_token`、`employee_email` 或密钥形态字段
- **THEN** contracts schema 校验与黄金向量判定均拒绝该事件

### Requirement: 密钥保护与脱敏

官方 API 凭据 SHALL 经独立 Kubernetes Secret 键（`GEMINI_API_KEY` 或 `VERTEX_SA_JSON`）注入，MUST NOT 进入仓库、ConfigMap 明文、台账、指标标签或审计 before/after。provider SHALL 优先使用 `x-goog-api-key` 请求头而非 URL `?key=`；seat-router 日志与错误序列化 MUST 脱敏 `AIza` 密钥、`ya29` 令牌、`?key=` 参数、Bearer 凭据与 PEM 私钥（从 assistant-adapter 补齐模式并先加失败测试）。指标标签 MUST NOT 包含密钥、完整项目数字 ID 或提示词。密钥轮换与吊销步骤 SHALL 写入管理员 runbook。

#### Scenario: 日志与错误脱敏

- **WHEN** URL、错误 message、嵌套日志对象或 pino 输出流包含 AIza、ya29、`?key=`、Bearer 或 PEM 片段
- **THEN** 输出中对应片段全部替换为 `[REDACTED]`

#### Scenario: 仓库模板不含真值

- **WHEN** 检查 deploy 清单、测试 fixtures 与 openspec 文档
- **THEN** 仅存在占位符与 fake 测试值，不存在真实 Gemini/Vertex 密钥

#### Scenario: 指标标签安全

- **WHEN** 抓取任一 `jupiter_payg_*` 指标
- **THEN** 标签仅含 caller_id、policy_id、授权 model pattern、result 等有界非密维度

#### Scenario: 吊销流程可操作

- **WHEN** 管理员按 runbook 吊销已配置的 API key
- **THEN** 后续兜底得到 `provider_auth_error` 分类与告警，原坐席池链路不受影响

### Requirement: 指标错误契约与一致性

系统 SHALL 在 `shared/contracts` 登记全部 PAYG 指标名与 `payg_budget_exceeded` 错误码，并重新生成 JSON 数据工件、JSON Schema 与黄金向量；未登记指标名 MUST NOT 通过契约校验，draft 错误码 MUST NOT 被服务使用。官方 401/403/429/5xx 与超时 SHALL 映射为脱敏的稳定错误分类（复用 `model_dispatch_upstream_error`、`model_dispatch_timeout` 与 result 标签），MUST NOT 把上游响应体或凭据透传给调用方。契约正本、生成工件、seat-router `errors.ts` 与管理 OpenAPI 的一致性测试 MUST 全部通过。

#### Scenario: 使用未登记指标名失败

- **WHEN** 服务代码构造未在 METRIC_CATALOG 登记的 PAYG 指标
- **THEN** 启动构造期 `metricNameSchema` fail-fast 或契约测试失败

#### Scenario: 官方错误映射脱敏

- **WHEN** provider 返回 401 key 无效或 429 限流
- **THEN** 调用方收到既有稳定错误码，日志仅记录 `provider_auth_error`/`provider_rate_limited` 分类，不含上游 body 与密钥

#### Scenario: 工件漂移被拦截

- **WHEN** 修改 TS 契约正本后未运行 `gen:artifacts`
- **THEN** artifact-drift 测试失败并指出失步的 JSON 或 schema 文件

#### Scenario: 管理 OpenAPI 路由一致

- **WHEN** 双向比对 `/admin/v1/payg/*` 注册路由与 `admin-api.yaml`
- **THEN** 路径、方法、`x-allowed-roles` 与 `x-error-codes` 完全一致

### Requirement: 出口部署默认值与真机用户门

部署清单 SHALL 以占位符增量提供 PAYG ConfigMap 与 Secret 键；默认开关 false 且未配置凭据时，seat-router MUST 正常启动且原坐席池链路不受影响。出口 SHALL 复用现有 `HTTPS_PROXY` 海外 Squid 与 `NODE_USE_ENV_PROXY=1`，并把 `generativelanguage.googleapis.com`、`*-aiplatform.googleapis.com`、`oauth2.googleapis.com` 域名清单交付 `harden-egress-network` 合并；NetworkPolicy 成套实施前由 Squid 白名单放行。真实 GCP 项目开通、凭据写入、预算设定与真实付费冒烟 MUST 保持 BLOCKED-ON-USER，仅在用户提供 key、设定预算并书面确认单次烧钱测试后执行。

#### Scenario: 默认模板安全启动

- **WHEN** 使用未替换占位符且 `PAYG_FALLBACK_ENABLED=false` 的清单部署
- **THEN** Pod 健康、无付费流量，PG/Redis/seat-agent 等集群内地址经 NO_PROXY 直连

#### Scenario: 出口域名清单完整

- **WHEN** 核对 egress 合并清单与管理员 runbook
- **THEN** 官方 API 域名、OAuth token 域名、443 端口、DNS 与 Squid 白名单步骤齐备

#### Scenario: 真机门未满足不烧钱

- **WHEN** 仅有 fake provider 测试而无用户书面确认
- **THEN** 真实付费验收任务保持未勾选，不执行任何真实计费调用

#### Scenario: PAYG 故障不影响原链路

- **WHEN** PAYG 凭据缺失或 payg 模块初始化失败
- **THEN** 既有 chat 派发、管理 API 与健康探针保持可用，兜底按 fail-closed 拒绝
