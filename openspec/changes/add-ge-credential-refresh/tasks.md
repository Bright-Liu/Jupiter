# Tasks

> ✅ **立项评审通过（2026-12-28，受用户委托代评）**：四工件经独立评审并完成 P1 修订（结论见本目录 review-notes.md）。实施放行：巡检自动化/子代理可创建 worktree 实施本 change，但必须遵守——任务内 BLOCKED-ON-USER/BLOCKED-ON-现场/烧额度与真实凭据项仍是硬门不得绕过（ge-refresh 第 0 组路线裁决、payg 第 6 组真实付费门、multinode 现场验收均未解除）；真实外部调用一律 mock；同文件串行合并纪律照 proposal 执行；绝不 git push。

> 实施期纪律（闸门解除后生效）：按全局 worktree 规则建 `.worktrees/ge-credential-refresh` 与同名分支，小步提交；web 测试不在本 change 范围；共享包 `shared/contracts` 与 add-observability-stack、harden-egress-network 的合并顺序在组 1/3 注明。所有真实凭据操作只由用户或用户明确授权的会话执行，任务产出命令与预期结果但不代跑凭据提取。

## 0. 路线裁决（用户门）

- [ ] 0.1 BLOCKED-ON-USER：向用户呈交 design.md「路线裁决」三路线对照（A 自有 GCP OAuth 客户端、B gcloud ADC authorized_user、C 借用 agy 凭据）与推荐 A 的理由；等待用户在对话或本文件「路线裁决记录」书面选择。预期结果：design.md 裁决记录填写路线、裁决人、日期；未填写前 0.2 之后所有任务保持 blocked，任何会话不得自行选路开工。
- [ ] 0.2 把用户书面裁决回填 design.md「路线裁决记录」与本文件勾选状态；若选 C，必须同时满足两个解禁条件：用户书面写明承担合规风险，且 Virgo `google_account_credential_forms.md` §3.5 的 T5 裁决被正式更新（Virgo 库不在本仓，另由用户指令修改）。缺一仍按 C 排除处理，实施不得开始。预期结果：裁决可追溯，包含日期与附加条件。
- [ ] 0.3 路线 A 用户操作项（BLOCKED-ON-USER，实施会话只提供逐步指引不代持凭据）：在用户自有 GCP 项目配置 OAuth consent screen（确认 Internal 或 External Testing/Production 及其 refresh_token 有效期后果）、创建 OAuth client（倾向 Installed 类型）、持证用户在受控机器完成一次性浏览器授权。预期结果：用户取得自己项目签发的 client_id、client_secret、refresh_token 三个值，并存入本机 0600 临时文件；任何值不进入聊天、仓库、命令行明文参数与 shell 历史记录文件。
- [ ] 0.4 路线 B 取证项（仅当用户选 B）：用 Google 官方文档核实两点并把来源 URL 与结论写入 design.md Open Questions/裁决记录：ADC authorized_user 客户端凭据用于服务端无人值守 refresh 的条款适用性；数据中心 IP 刷新的风控与配额说明。用户书面确认接受后才允许 0.5。预期结果：条款结论有官方来源与用户确认记录；未确认则默认回到路线 A。
- [ ] 0.5 路线特性核实（组 5 真机项的前置文档版）：查 Google OAuth 官方文档确认所选客户端类型是否会在 refresh 响应轮换 refresh_token、Testing 模式 refresh_token 有效期、revoke 端点对 access/refresh token 的失效范围；结论回填 design.md D5 与 README 草稿。预期结果：文档结论标注来源与查阅日期，不确定项保留为真机验证项，不冒充事实。
- [ ] 0.6 凭据灌入预案：准备 `kubectl create secret generic assistant-adapter-ge-oauth --from-file=client_id=... --from-file=client_secret=... --from-file=refresh_token=...` 的操作指引（用 `--from-file` 不用 `--literal`，临时文件用后删除）与「不打印值」验证方法（只 `kubectl get secret -o jsonpath='{.data}' | wc -c` 或描述键名）。预期结果：README 步骤可由用户独立执行，全程无明文回显。

## 1. 契约与配置

- [x] 1.1 在 `shared/contracts/src/metrics.ts` 注册指标定义（名称以评审为准）：`jupiter_ge_token_expires_in_seconds`（gauge）、`jupiter_ge_credential_refresh_total`（counter，`result` 标签枚举）、`jupiter_ge_credential_refresh_consecutive_failures`（gauge）、`jupiter_ge_credential_state`（gauge，`state` 标签取令牌状态机枚举）；同步指标注册表测试与语言中立工件（若 contracts 有生成 JSON/文档的步骤则一并跑）。预期结果：未登记指标名无法通过 `metricNameSchema` 的既有测试，新指标在注册表测试与 `openspec validate add-ge-credential-refresh --strict` 中通过。（2026-12-29 落地 ea880fc；result 白名单取 design D6+D9 并集，429 单列 `http_429`、其余 4xx 归 `http_4xx`；gen:artifacts 产出第 10 个 schema）
- [x] 1.2 新增 `shared/contracts/src/credential-lifecycle-event.ts`：定义凭据生命周期审计事件 schema（事件名/action 枚举：`refresh_succeeded`、`refresh_failed`、`invalid_grant`、`token_rotated`、`rotation_persist_failed`、`credential_revoked_local`），字段只含 `identity_id`、`secret_ref`（namespace/name）、`state`、`reason_code`、`correlation_id`/`attempt_id`、时间戳；zod schema MUST 拒绝 `access_token`/`refresh_token`/`client_secret`/邮箱明文字段；从 `index.ts` 导出并补黄金向量与拒收测试。预期结果：合法事件解析通过，夹带令牌或邮箱字段的对象被拒收；`@jupiter/contracts` 构建与全量测试绿。（2026-12-29 落地 ea880fc；identity_id 用 pattern 排除邮箱形态而非 refine，保证 Zod 与 ajv 黄金向量双消费同判；八条向量入 manifest，365 测试全绿）
- [ ] 1.3 扩展 `services/assistant-adapter/src/config.ts`：按 design D3 增加 `GE_OAUTH_CREDENTIALS_DIR`、`GE_OAUTH_TOKEN_URL`、`GE_OAUTH_REVOKE_URL`（仅文档引用可只登记不入 schema）、刷新提前量/超时/文件 TTL/退避/慢探测/回写开关/Redis 锁 TTL 等配置；全部带校验与缺省值，错误信息只含变量名；保留 `GE_BEARER_TOKEN` 可选静态路径。预期结果：缺目录时不抛启动错误（回退静态 provider），非法数值启动失败且报错只点名变量；配置单测覆盖缺省、非法与双 provider 选择。
- [ ] 1.4 先补脱敏测试再扩展 `src/redact.ts`：新增 `client_secret` 表单/JSON 赋值、token 端点表单请求体（`grant_type=refresh_token&...` 中的 `refresh_token=` 值）、嵌套 JSON `refresh_token`/`client_secret`、Google 错误响应中可能回显的令牌形态；确认既有 `ya29.`、`refresh_token` JSON/赋值正则覆盖新样例。预期结果：新增样例先失败后通过，全部脱敏断言成立，脱敏后文本不含原始凭据片段。

## 2. 刷新运行时

- [ ] 2.1 新增 `src/upstream/oauth-token-provider.ts` 实现 `CredentialProvider`：从凭据目录按短 TTL 缓存读取三个文件（client_id/client_secret/refresh_token），实现 design D2 状态机、`getBearerToken` 到期检查与主动刷新定时器（`unref`，纳入 `shutdown.ts` 优雅停止）；token 请求复用现有出海代理 dispatcher（核实并复用上游 client 的 proxy agent，禁止假设 Node 原生 fetch 自动读 `HTTPS_PROXY`）。预期结果：mock 端点单测验证 cold→active→refreshing→active 转换、提前量阈值、定时器刷新与停机清理；不发无凭证请求。
- [ ] 2.2 实现进程内单飞与退避：并发调用共享同一刷新 Promise；网络/超时/5xx/429 指数退避加抖动；旧 access token 未过期时继续返回旧值；400 `invalid_grant` 与 `invalid_client` 分类进入终态/配置态并按慢探测间隔放行重试。预期结果：并发测试中断言 token 端点只收到一次请求；超时与 5xx 用例验证退避调度（注入假定时器）与旧令牌服务；invalid_grant 不产生重试风暴。
- [ ] 2.3 实现刷新请求/解析与脱敏日志：POST 表单 `grant_type=refresh_token`，`AbortController` 超时；校验 `access_token`/`expires_in`；成功/失败日志与审计事件经 `redactText`，只记录状态码、Google `error`/`error_description` 标准码、剩余秒数与状态；接入 1.2 的契约事件。预期结果：日志快照测试不含令牌与 secret；事件对象通过 contracts schema。
- [ ] 2.4 实现轮换与 SecretWriter 端口：定义 `CredentialStore` 接口（`read`/`compareAndUpdateRefreshToken`），Kubernetes 实现用 Pod 内 ServiceAccount 挂载的 token/CA 调 `GET/PATCH /api/v1/namespaces/<ns>/secrets/assistant-adapter-ge-oauth`，merge patch 仅改 `refresh_token` 与注解，resourceVersion 乐观并发，409 有限重读重试；回写失败保留旧值、内存继续服务、发 `rotation_persist_failed` 并按退避重试；`GE_OAUTH_ROTATION_WRITEBACK_ENABLED=false` 时用 no-op writer。预期结果：mock K8s API 单测覆盖成功、409 重试成功、403/API 不可用失败路径；断言失败时不调用任何 delete 或清空 patch，旧值语义保留。
- [ ] 2.5 实现跨副本 Redis 刷新锁：在现有 Redis 客户端上用 `SET NX PX` 加随机 owner 与 Lua compare-and-del；锁只存随机 owner，不存令牌；未持锁副本等待后重读文件缓存，锁超时允许接管；锁可配置关闭。预期结果：单测用 redis-mock 或注入命令覆盖互斥、TTL 过期接管、owner 误删防护；代码审查确认锁 value 与键名不含令牌片段。
- [ ] 2.6 装配与健康：改 `src/index.ts` 按「凭据目录存在且三键可读 → OAuth provider；否则 → 静态 token provider」选择实现并注入现有 executor；注册 1.1 指标与状态 gauge；`/health/ready` 或现有健康输出增加非密凭据状态（state 枚举与剩余秒数），liveness 不因刷新失败重启 Pod。预期结果：fastify inject 覆盖双 provider 选择、刷新后请求带新 Bearer、健康输出与 `/metrics` 无密钥；优雅关闭停止定时器与锁续期。
- [ ] 2.7 单元/集成测试补齐：mock OAuth 端点（可注入 fetch 的本地假服务器或 fetch 桩）覆盖到期前刷新、未到期不刷新、refresh_token 轮换、400 invalid_grant、网络超时、5xx 退避、并发单飞、文件删除 revoked_local、Secret 回写冲突；fastify inject 串联 mock token 端点加 mock GE 上游。预期结果：`services/assistant-adapter` 测试与 typecheck 全绿，覆盖率不低于现有口径；先写失败测试再实现的模块在提交说明注明。

## 3. 部署与降级 runbook

- [ ] 3.1 修改 `deploy/k8s/assistant-adapter.yaml`：新增独立 Secret `assistant-adapter-ge-oauth`（三键全占位加身份/状态标签注释）、ServiceAccount `assistant-adapter`、Role/RoleBinding（`resourceNames` 限定该 Secret，仅 get/update/patch）、只读 volume 与 volumeMount、`GE_OAUTH_*` 环境变量；保留 `GE_BEARER_TOKEN` 与旧 Secret 键作为迁移回退；模板注释写明占位符与「禁止提交真实值」。预期结果：YAML 解析通过，`kubectl kustomize`/dry-run 语法检查在有集群上下文的机器通过（本机无集群时只做客户端 YAML 解析并注明未做 API discovery 校验，沿用既有惯例）。
- [ ] 3.2 在 `deploy/k8s/README.md` 新增「GE OAuth 凭据自动续期（ge-credential-lifecycle）」章节：架构与状态机一句话说明；组 0 授权与 `--from-file` 灌 Secret 步骤；迁移五步（新镜像双 provider → 建 OAuth Secret → apply 带挂载模板 → 验证 → 观察后移除静态令牌）；回滚到 `GE_BEARER_TOKEN` 加手动四步的完整命令与每步预期输出（含 `rollout restart` 成功输出与「只 apply 不 restart 不生效」的原因）；过期现象（502 `internal_error`、`upstream_status_401`）与先续期勿当出海故障的提示。预期结果：新照做的运维能不看聊天记录完成灌入、迁移、回滚；占位符清单与模板一致无缺漏。
- [ ] 3.3 凭据文件与渲染工具纪律：把易失 `/tmp/jupiter-ge-deploy/render.mjs` 的无密部分（占位渲染、剩余分钟摘要不打印令牌）收敛为仓内版本化脚本或在 README 标注其重建方式；任何脚本 MUST NOT 包含真实令牌、client_secret 或钥匙串提取逻辑（路线 C 禁令）。预期结果：仓内脚本仅处理占位符/集群读取，`grep -R` 检查无 `ya29.`/`GOCSPX-`/真实 token 片段；脚本 `--help` 或干跑输出只含非敏感摘要。
- [ ] 3.4 网络依赖跟踪：在 README 与本任务记录 token 端点经 `HTTPS_PROXY` 出海的验证方法（刷新后 Squid 日志出现到 `oauth2.googleapis.com:443` 的 CONNECT 200，不打印认证头）；harden-egress-network 实施时由其 change 统一改 egress 代理与 `network-policies.yaml`，本 change 不提前改网络策略；若该 change 长期占位，登记「代理明文 Basic 认证」风险沿用现有试点限制第 2 条。预期结果：依赖关系在两个 change 的 tasks/proposal 可互查，切换责任与验收点明确。
- [ ] 3.5 合并纪律：本 change 与可能改 `services/assistant-adapter/src/index.ts`、`shared/contracts` 的在途 change（add-anthropic-messages-api、add-openai-responses-api、add-multimodal-image-input、add-payg-fallback-guard 等）串行 rebase；合并后重跑 adapter 测试、contracts 测试与 `openspec validate --strict`（本 change 与受影响 change 双向）。预期结果：无并行 worktree 互相覆盖，冲突解决后全绿。

## 4. 吊销/离职生命周期

- [ ] 4.1 README 吊销 runbook：Google revoke 调用指引（token 从 Secret/受控文件读入，禁止打印；只输出 HTTP 状态码）或管理台撤销路径；`kubectl delete secret` 与 patch 清空两式；`rollout restart deploy/assistant-adapter` 立即清内存；吊销后验证清单（指标状态、请求失败形态、Squid/Google 侧无新成功调用）。预期结果：每步有命令占位、预期结果与失败处置；演练在组 5 经用户批准后执行一次并回填实测结果。
- [ ] 4.2 离职核对清单与登记红线：README 表格覆盖 Google 账号停用/撤销、Secret 与卷清除、caller key 与 New API 渠道停用、滚动与流量验证、审计归档；明确凭据登记只允许身份 ID、Secret/卷引用、状态与时间戳（v1 落在 Secret 标签/注解加 README 身份清单），禁止 PG/Redis/文档/聊天保存 OAuth 明文与 refresh_token；若未来多身份需要库表，另立 change 且 schema 先过 contracts 禁存校验。预期结果：清单可由运维独立勾选执行；全仓 grep 与代码审查无凭据落库路径。
- [ ] 4.3 审计事件与告警移交：确认 1.2 事件在刷新、轮换、失败、吊销检测路径实际发出且可经结构化日志检索（按 identity_id/correlation_id）；向 add-observability-stack 移交告警规则草案（`invalid_grant` 立即告警、连续失败阈值、到期 gauge 异常、`rotation_persist_failed`），规则文件按其 change 流程落规则（其 tasks 3.16 已登记 `JupiterGeTokenRefreshFailing` 为 blocked-by 本 change）；规则文件归其 change 产出，本 change 只在 design/README 交付建议阈值与指标名，不越权改其目录文件。预期结果：事件名全部来自 contracts 注册表；告警草案含指标名、阈值建议、runbook 链接与级别建议。
- [ ] 4.4 边界与组织行动登记：在 proposal/最终报告登记与 add-identity-state-store 的边界（通道二身份目录/冻结七态归它，通道一 OAuth 归本 change）；登记 R10 法务评审、Google 条款适用性终审、GE 许可 2027-01-15 续期为组织行动，不立代码任务；登记服务账号显式分证/WIF 为 Virgo 附录 B.4 P5 后续候选。预期结果：最终报告「未做与后续」节含三项组织/后续条目及责任归属，不冒充本 change 已解决。

## 5. 测试与真机验收（阻塞）

- [ ] 5.1 本地全量验证：`openspec validate add-ge-credential-refresh --strict` 通过；`shared/contracts` 与 `services/assistant-adapter` 的 typecheck、lint、单测全绿；`scripts/verify-all.sh`（若覆盖上述包）通过；脱敏与契约黄金向量测试单独复跑。预期结果：全部命令退出码 0，输出无真实凭据（测试夹具只用合成假令牌）。
- [ ] 5.2 BLOCKED-ON-USER 真机首次刷新：用户完成组 0 凭据灌入并明确授权后，在九江试点命名空间 apply；观察一个刷新周期（可临时调小 `GE_OAUTH_REFRESH_SKEW_SECONDS` 或等待临期），确认日志出现 `refresh_succeeded`、access token 剩余时间重置、对话请求连续成功且无需 restart；Squid 日志出现 token 端点 CONNECT 200。预期结果：连续跨越至少一次令牌有效期边界的对话成功；证据只记录状态码、剩余秒数与 request/correlation ID，不记录令牌值。未获授权不得执行。
- [ ] 5.3 BLOCKED-ON-USER 失效演练：用户书面批准后，由用户执行或在用户在场时对测试身份故意作废 refresh_token（Google revoke 测试 token 或写入无效值），验证 adapter 进入 `invalid_grant`、告警指标/日志事件触发、对外按既定语义失败、手动四步降级恢复成功；演练后恢复正式凭据。预期结果：告警链路与 runbook 经一次实弹检验，实测结论回填 README 验证状态节；未实测项明确标注，不得写成已验证。
- [ ] 5.4 BLOCKED-ON-USER 轮换与回写验收（条件项）：仅当 0.5 确认/真机观察到 Google 返回新 refresh_token 时执行；验证 Secret 被乐观更新、注解时间戳变化、删除 Pod 重建后从卷读取新值继续服务；人为制造一次回写失败（如临时收紧 RBAC）验证旧值保留、重试与 `rotation_persist_failed` 事件。预期结果：轮换闭环与不丢态语义各有一条实测记录；若该客户端不轮换，记录「未观察到轮换」并说明 D5 代码仍保留兜底。
- [ ] 5.5 归档与同步：验收完成后按 openspec-archive-change 流程归档，spec delta 合入 `openspec/specs/ge-credential-lifecycle/spec.md`（delta 头转为正式 `## Requirements`）；确认归档校验 `openspec validate --archived` 与全量 `openspec validate --all --strict`；Virgo ADR/裁决同步状态按 0.2 记录核对。预期结果：归档后 capability 出现在 `openspec/specs/`，任务全部勾选或遗留项显式转登记；归档前任何未完成的阻塞真机项不得勾选完成。

## Workflow follow-up

- 归档走 openspec-archive-change；本 change 只新增 capability `ge-credential-lifecycle`，不修改已归档 assistant-adapter 主 spec。
- 后续候选另立 change：多身份 Secret 选择与池化轮换（接 add-seat-pool-scheduling）、集中式单写者刷新 sidecar/Job、服务账号显式分证/WIF（Virgo 附录 B.4 P5）、专用吊销/审计管理 API 与 add-admin-console 页面、add-observability-stack 告警规则落地、harden-egress-network 代理切换。
