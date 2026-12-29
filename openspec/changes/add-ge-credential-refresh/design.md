# Design

> ✅ 立项评审已通过（2026-12-28，见本目录 review-notes.md）：本文件为经评审的设计，实施会话可据此建 worktree 推进；路线裁决等 BLOCKED-ON-USER 硬门不变，真实凭据操作仍只由用户执行。

## Context

通道一链路为 New API → assistant-adapter（2 副本，九江集群 jupiter 命名空间）→ 海外 Squid（`HTTPS_PROXY`）→ GE streamAssist。adapter 的上游鉴权已经抽象为 `CredentialProvider` 端口（`services/assistant-adapter/src/upstream/credentials.ts`），当前唯一实现是 `StaticTokenCredentialProvider`，令牌来自环境变量 `GE_BEARER_TOKEN`（Secret 键同名），缺失时抛 `credential_missing`。

调查事实底座（2026-12-27/28，详见项目记忆 `jupiter-ge-oauth-client-facts` 与 `jupiter-real-model-request-plan`）：

- 刷新端点：`POST https://oauth2.googleapis.com/token`，`grant_type=refresh_token`，另需 `client_id`、`client_secret`。access token 有效期约 3600 秒。
- 集群经海外 Squid 可访问 `oauth2.googleapis.com:443`（Squid 日志仅有到 `*.googleapis.com:443` 的 CONNECT 200）。
- 本机 agy 登录态由客户端 `884354919052-36trc1jjb3tguiac32ov6cod268c5blh.apps.googleusercontent.com` 签发；agy 二进制 strings 可见 4 个客户端 ID 与多个 `GOCSPX-` 密钥，配对需真实刷新试。
- 服务账号路线被 E2（2026-12-21）否决：挂齐三条 IAM 角色仍在许可层被拒；持证用户 OAuth 身份调 streamAssist 有 200 实证。
- 本机当前无 gcloud、无 ADC 文件（2026-12-18 曾存在的 ADC 已在 2026-12-24 前消失）；agy 钥匙串条目为 `gemini` / `antigravity-unified`，兜底文件路径 `~/.gemini/antigravity-cli/antigravity-oauth-token`（0600）。
- 知识库 Virgo `google_account_credential_forms.md` §3.5 把复刻消费者 OAuth 流（含取用硬编码客户端凭据）归为 T5「令牌外用」禁止项一；§9.4 排序第 1 位是持证用户 OAuth 凭据；ADR-007 把刷新、吊销、离职回收定为通道一工作项，契约红线为数据库不存 OAuth 明文/refresh token，只存卷引用。

本设计的刷新运行时对三条路线中立：路线差别只在 refresh_token 与客户端凭据由谁签发，adapter 消费的都是同一组三个值（client_id、client_secret、refresh_token）加标准 token 端点响应。

## Goals / Non-Goals

**Goals:**

- 令牌到期前自动刷新，刷新成功后不重启 Pod、不需要人工四步操作。
- 凭据只经挂载 Secret 卷进入进程；不进 PostgreSQL/Redis 明文、不进日志/指标标签/错误体。
- 刷新失败有退避、有状态、有指标、有告警接口，旧令牌有效期内服务不中断；彻底失效时安全失败并可回退手动四步。
- refresh_token 轮换时新令牌可靠持久化，任何写失败路径都不丢旧态。
- 吊销与员工离职有可执行 runbook 和契约化审计事件。
- 路线选择由用户书面拍板；C 路线在裁决变更前保持排除。

**Non-Goals:**

- 不实现通道二（agy 身份目录树、MinIO、身份授权态同步），归 add-identity-state-store。
- 不验证服务账号显式分证、WIF、浏览器 Cookie 路线（Virgo §9.4 第 2/3 名与附录 B.4 P5）。
- 不做专用凭据管理微服务、管理控制台页面与自动化离职 HR 联动。
- 不替代 add-observability-stack 定义告警规则，本 change 只交付指标、结构化事件与建议规则输入。
- 不替代 harden-egress-network 做 egress 代理加固与 NetworkPolicy 收敛。

## 路线裁决（用户门，BLOCKED-ON-USER）

### 路线 A：用户自有 GCP 项目 OAuth 客户端（推荐）

形态：用户在自己的 GCP 项目创建 OAuth consent screen 与 OAuth client ID（Installed app 或 Web application 类型），持证用户在受控机器完成一次浏览器授权（authorization code + PKCE 或 loopback 重定向），取得该项目自己签发的 refresh_token；把 client_id、client_secret、refresh_token 灌入集群独立 Secret。adapter 用标准 refresh grant 续期。

合规：高。客户端属于用户/组织自己的项目，授权流与 refresh grant 均为 Google 标准 OAuth 2.0 用法；与 Virgo §9.4 第 1 名「持证用户 OAuth 凭据」和 ADR-007 一致；不触及 T5。注意 Google OAuth 条款对 client_secret 保密、验证与品牌展示的要求；内部使用可选择 consent screen 为 Internal（仅限本组织账号，需 Workspace）或 External + Testing。

成本：中。需要一次性 GCP 控制台配置与授权操作；需要确认 consent 发布状态对 refresh_token 有效期的影响（External Testing 模式下 refresh token 可能短期失效，实施第 0 组任务要求以 Google 官方当前文档核实并记录；Production 发布或 Internal 可获长期 refresh_token）。多身份池化时每个持证用户需各自授权一次，未来由多 Secret/身份引用承接。

风险：consent 配置错误会在首次授权或刷新时暴露（可在准入前用 mock 之外的一次性真实验收捕获）；refresh_token 受 Google 失效策略约束（用户改密、主动撤销、长期闲置、客户端被删等），因此吊销 runbook、失效告警与手动降级必须先就位。

### 路线 B：gcloud 官方客户端 authorized_user 凭据流

形态：在受控机器安装 gcloud 并执行 `gcloud auth application-default login`，生成 `type=authorized_user` 的 ADC JSON（含 client_id、client_secret、refresh_token 三字段，Virgo §3.2）；提取三字段灌入同一 Secret 形态。容器与集群不安装 gcloud，adapter 直接对 token 端点发 HTTPS 请求。

合规：中高，但有一个必须核实的未决点。ADC authorized_user 是 Google 文档化的标准凭据形态，本机 2026-12-18 曾用该身份实测 streamAssist 返回 200；项目记忆也把「gcloud 官方客户端签发」表述为受支持的标准做法。未决点：ADC 内 client_id/client_secret 是 gcloud 官方客户端凭据，把它用于脱离 gcloud CLI 的服务端无人值守刷新，是否符合该客户端的使用条款与 Google API 服务条款，需要在第 0 组任务用官方条款页面取证并由用户书面确认；未完成取证前按「可行但未放行」处理。

成本：低起步。无需自建 OAuth 客户端与 consent screen；但本机当前无 gcloud/ADC，需要安装、登录与字段提取（提取只在用户受控机器进行，值直接写入 Secret，不打印不入仓库）。多账号隔离需要多次登录与 ADC 文件隔离，操作纪律比路线 A 零散。

风险：官方客户端策略可能随版本调整；refresh_token 的授权对象是 gcloud 客户端，Google 对官方客户端的异常使用（例如大量数据中心 IP 刷新）可能触发风控；条款解释权在 Google，组织合规口径（R10 法务评审）未覆盖前不能视为终审。

### 路线 C：借用 agy/Antigravity 客户端凭据（本 change 设计排除）

形态：从 agy 二进制 strings 提取 `884354919052-…` 客户端 ID 与 GOCSPX 密钥并配对，从钥匙串条目 `gemini` / `antigravity-unified` 或兜底文件取 agy refresh_token，在 adapter 内复刻刷新与授权流。

合规：明确排除。Virgo §3.5 与调研结论篇把复刻该消费者 OAuth 流（取用硬编码客户端凭据、模拟客户端指纹）归为条款禁止项一「令牌外用」，编号 T5；生产设计篇明确不吸收这类实现；§3.1 指出该客户端凭据不属于任何账号，吊销它会让所有复刻第三方项目一起失效，是族级风险。本 change 的规格「路线合规门」要求：未出现用户书面承担合规风险、且 Virgo T5 裁决被正式更新的记录前，系统 MUST NOT 提供该路线的代码、提取脚本、部署模板或实测任务；本 change 评审纪律同样明令严禁提取/使用 agy refresh_token 或二进制内 client_secret 做实测。

成本与风险：表面材料现成、起步最快；实际风险最高，包括合规禁止、客户端指纹/UA 与 scope 变化（agy 令牌 scope 不含 `auth/aicode`，配对需真实试错）、客户端轮换或吊销的族级失效、agy 自升级（五天三版的历史）带来的不可预告变更。

现状边界：当前试点的静态令牌来自用户已批准的手工四步流程（人在本机用 agy 正常登录态取短期 access token，只搬 access token 进 Secret）。它不是「自动复刻刷新流」，本 change 不扩大该用法；自动刷新上线后，手工四步仅作为失效降级 runbook 保留。

### 对照与推荐

| 维度 | A 自有 OAuth 客户端 | B gcloud ADC | C 借用 agy 凭据 |
|:---|:---|:---|:---|
| 合规地位 | 标准用法，与 ADR-007/§9.4 一致 | 标准凭据形态，服务端刷新条款待取证 | T5 明文禁止项一，设计排除 |
| 起步成本 | 中：控制台配置加一次授权 | 低：装 gcloud 登录后取三字段 | 表面最低，实际合规成本不可接受 |
| 长期可控性 | 高：客户端自有，可独立审计/吊销 | 中：依赖官方客户端策略与条款解释 | 低：随 agy/Google 风控被动变化 |
| 多身份扩展 | 每用户授权，天然对应身份池 | 多账号 ADC 隔离操作零散 | 多账号共用被控客户端，族级连坐 |
| 主要技术风险 | consent 发布状态与 refresh 有效期 | 数据中心刷新风控、条款未决 | 密钥配对、指纹变更、族级吊销 |
| 本 change 处置 | 推荐，门后实施 | 备选，取证加书面确认后可实施 | 不实现；解禁需用户书面承担风险并更新 Virgo |

推荐路线 A。决策记录落点：用户书面选择（含日期、路线、附加条件）回填本文件「路线裁决记录」小节与 tasks 0.2；Virgo 侧 ADR-007 的后续裁决（新增 ADR 或修订）位于知识库仓库，不在本仓写权限内，由用户明确指令后另行同步。在裁决记录为空时，任何实施任务保持 blocked。

### 路线裁决记录（2026-12-29 用户拍板，同日 A→B 改裁）

- 裁决路线：**B（gcloud ADC authorized_user，即 POC 01 Workbuddy 同款形态）**
- 裁决人：用户（Bright）对话原话「方案从A改回B」（2026-12-29；当日早些时候曾拍板 A 并回填，同日改裁 B，历史见 git 05146b7 与本节[Memory]）
- 日期：2026-12-29
- 附加条件：0.4 两项取证（本节下方，已带官方来源完成）；用户自担 R10 法务未终审的内部合规状态
- Virgo 同步状态：未同步（ADR-007 后续裁决由用户明确指令后另行同步知识库）

**tasks 0.4 取证结论（B 硬前置，2026-12-29 完成，来源均为 Google 官方文档）**：

1. **服务端无人值守 refresh 的条款适用性**：官方 ADC 文档（cloud.google.com/docs/authentication/application-default-credentials）明示 ADC「your code can run in either a development or production environment」，全文**无** authorized_user 仅限开发环境的禁用条款；GCP 生产「preferred」是附着 SA（经 metadata），但 E2（2026-12-21 实测）streamAssist 许可层拒绝 SA、仅持证用户身份可调，SA 路线对本场景不可用。gcloud 默认 client 是标准 installed-app 客户端，refresh grant 走 oauth2.googleapis.com/token 标准流程。
   - 剩余风险（如实记录）：①该 client 属 Google，其行为/撤销策略不受用户控制；②内部 R10 法务未终审。
2. **数据中心 IP 刷新的风控/配额**：官方 refresh_token 失效原因清单（developers.google.com/identity/protocols/oauth2）为——用户撤销、6 个月未用、改密（含 Gmail scopes）、超 100 枚、时限授权到期、admin_policy_enforced、GCP admin 会话时长超限（invalid_grant + error_subtype=invalid_rapt）。**清单不含 IP 信誉/异常活动**——数据中心 IP 刷新不是官方文档记载的失效触发器。剩余风险（如实记录）：Google 可能施加未记载的风控（经验性风险）；若用户账号属 Workspace 且 admin 配置了会话时长，invalid_rapt 可使令牌失效。缓解：小时级刷新使 6 个月规则无关；scope 为 cloud-platform 不含 Gmail（改密不触发）；监控 invalid_grant 告警（README 告警移交草案已含）。

**备选路线 A 记录（自有 GCP OAuth Installed 客户端，防遗忘）**：
- 当日早先裁决为 A（05146b7 回填，consent screen Internal/Production→Desktop client→浏览器授权取三值），同日改裁 B。切回 A 的操作路径：tasks 0.3 三步 GCP 操作指引已在本 change 历史与对话记录中；灌入步骤与本 change 完全一致（同一 Secret 三键）。
- A 与 B 对本 change 代码无感：oauth-token-provider 只消费三值文件，换路线=重灌 Secret 三值+rollout restart，零代码改动。
- 0.5 路线特性在 B 下的口径：gcloud 默认 client 非「Testing 发布状态的自建 client」，**7 天过期限制不适用**；标准 refresh grant 不轮换 refresh_token 的结论跨路线成立；revoke 语义结论跨路线成立。

## D1 运行时形态：adapter 内 token provider（三选一裁决）

备选一：文件监听 + adapter 内刷新。备选二：短 TTL 内存缓存 + 请求驱动刷新（推荐合并采用）。备选三：独立 sidecar/定时 Job 写共享卷或 Secret。

裁决：采用「adapter 内 `OAuthRefreshTokenProvider` + 挂载文件读取 + 短 TTL 内存缓存 + 到期前主动刷新」。理由：

- `CredentialProvider` 端口已存在，替换实现即可，上游客户端零改动；2 副本各自持有内存 access token，不引入新组件。
- access token 缓存在内存（不落盘），refresh_token/client 凭据从只读挂载的 Secret 卷读取；短 TTL 文件缓存（缺省 30 秒）让 Secret/卷更新与轮换回写能被下一进程生命周期感知，而不必 fs-watch（Secret 卷由 kubelet 周期同步，watch 语义在 kubelet 与挂载实现间不稳定）。
- 主动刷新由两类触发组成：取令牌时检查剩余有效期（请求驱动兜底），加一个 `unref` 定时器在到期前阈值点刷新（低流量时也保持温热并提前暴露失效）。定时器纳入优雅停机。
- sidecar 方案被否决为 v1 主形态：每 Pod 一个 sidecar 仍有双副本轮换竞争，且新增镜像、分发与运维面；单写者 sidecar/Job 可作为未来多身份集中刷新的演进方向，届时另立 change。

## D2 令牌状态机

状态仅存在于 provider 内存与指标中，不持久化状态枚举到数据库：

1. `unconfigured`：凭据目录或必需键缺失。`getBearerToken` 抛 `credential_missing`（沿用现有错误分类，对外 503），不发无凭证请求。
2. `cold`：已加载 refresh_token/client 凭据，尚无 access token。首次取令牌触发刷新。
3. `active`：access token 存在且剩余有效期大于提前量（缺省 300 秒）。直接返回缓存。
4. `refreshing`：已有刷新在途（进程内单飞）。并发调用 await 同一 Promise，不重复发请求。
5. `refresh_failing`：最近一次刷新为可重试失败（网络、超时、5xx、429），按指数退避加抖动调度下一次；若旧 access token 未过期，继续返回旧令牌；旧令牌过期后进入 fail-closed 的失效请求路径。
6. `invalid_grant`：token 端点返回 HTTP 400 且错误码为 `invalid_grant`（含 refresh_token 被吊销、客户端不匹配等）。停止高频重试，按慢速探测间隔（缺省 10 分钟，可配）允许人工修复后的下一次尝试；置高优先级指标与日志事件。
7. `revoked_local`：检测到凭据文件被删除/清空（吊销 runbook 或 Secret 删除），立即擦除内存 access/refresh token，回到 `unconfigured`；文件短 TTL 重读保证该动作在缓存周期内生效，rollout restart 用于立即清内存。

转换要点：成功刷新（含新 expires_in）→ `active`；响应含新 refresh_token → 先走 D5 持久化再替换内存；400 `invalid_grant` → `invalid_grant`；401 来自 GE 上游但本地认为 token 未过期时，允许触发一次强制刷新后重试（沿用 adapter 现有 maxRetries 预算，不新增无限重试）。

## D3 Secret、卷与权限模型

新增 Secret `assistant-adapter-ge-oauth`（与现有 `assistant-adapter-secret` 分离，缩小写权限影响面），`type: Opaque`，键：

- `client_id`：OAuth 客户端 ID（非密级但随 Secret 管理，避免与路线绑定的模板分散）。
- `client_secret`：OAuth 客户端密钥（路线 A/B 必需；模板占位）。
- `refresh_token`：长期刷新令牌（最高敏感级）。
- 可选标签/注解：`jupiter/identity-id`、`jupiter/channel=channel1`、`jupiter/credential-status=active|revoked`、`jupiter/rotated-at`，只存非密引用与状态时间戳，作为「凭据登记只存卷引用/身份 ID」的 v1 落点；不新建数据库表。

挂载：`volumeMounts` 只读挂到 `/etc/jupiter/ge-oauth`（环境变量 `GE_OAUTH_CREDENTIALS_DIR` 可覆盖）；adapter 现有 `assistant-adapter-secret` 的 `GE_BEARER_TOKEN` 环境变量在迁移期保留。

RBAC（仅轮换回写启用时需要）：新增 Namespaced ServiceAccount `assistant-adapter`（当前模板未指定 SA，用 default），Role 仅对 Secret `assistant-adapter-ge-oauth` 授予 `get`、`update`、`patch`（resourceNames 限定单个 Secret），RoleBinding 绑定；不授 list/watch 全量 Secret 权限。若路线裁决确认所选客户端不轮换 refresh_token，可在实施时把回写开关默认关闭并省略 Role（任务组 0/2 保留该分支）。

配置项（`src/config.ts`，校验失败只报变量名，沿用 ConfigError 纪律）：

- `GE_OAUTH_CREDENTIALS_DIR`（缺省 `/etc/jupiter/ge-oauth`；目录不存在时视为未配置而不是启动失败，保证静态模式与旧部署可启动）。
- `GE_OAUTH_TOKEN_URL`（缺省 `https://oauth2.googleapis.com/token`，测试覆盖为 mock 端点）。
- `GE_OAUTH_REVOKE_URL`（仅 runbook/文档使用，不由服务调用）。
- `GE_OAUTH_REFRESH_SKEW_SECONDS`（缺省 300）。
- `GE_OAUTH_REFRESH_TIMEOUT_MS`（缺省 10000）。
- `GE_OAUTH_FILE_CACHE_TTL_MS`（缺省 30000）。
- `GE_OAUTH_BACKOFF_BASE_MS` / `GE_OAUTH_BACKOFF_MAX_MS` / `GE_OAUTH_INVALID_GRANT_RETRY_MS`（缺省 1000 / 300000 / 600000）。
- `GE_OAUTH_ROTATION_WRITEBACK_ENABLED`（缺省 `true`，无 RBAC 或确认不轮换时可关）。
- `GE_OAUTH_REFRESH_LOCK_TTL_MS`（缺省 30000，Redis 跨副本锁）。

## D4 并发控制：进程内单飞加跨副本 Redis 短锁

- 进程内：`refreshInFlight: Promise<TokenSet> | null`，所有并发 `getBearerToken` 共享同一 Promise；成功/失败后清空，失败按退避窗口拒绝过早重试。
- 跨副本：adapter 已有 Redis（准入限流）。轮换场景下两副本若并用同一 refresh_token，Google 可能轮换使旧值失效，造成互踩 `invalid_grant`。刷新前用 `SET jupiter:ge-oauth:refresh-lock <random-owner> NX PX <ttl>` 取锁；锁值是随机 owner 标识，不含任何令牌；刷新加回写完成后用 Lua 比较 owner 释放。未取锁的副本不直接刷新，短暂等待（例如 2 秒轮询，上限到 TTL）后重读 Secret 卷/文件缓存；若仍无新 access token，则允许以只读刷新（不回写）或在锁超时后接管。
- 互斥保证的边界（与 spec 场景「两副本并发轮换互斥」同一口径）：锁的可测不变量是「非持锁副本 MUST NOT 与持锁副本并发用同一 refresh_token 刷新」；持锁副本回写前崩溃的兜底（锁超时接管、只读刷新、`invalid_grant` 失效态告警与 runbook）不属本互斥场景保证，由 D5 回写失败语义与 D6 降级路径承接。
- 不把 access token 或 refresh_token 写入 Redis：Redis 只存短期互斥锁，遵守 ADR-007「数据库不存 OAuth 明文/refresh token」红线的精神（Redis 是持久化/可审计的数据存储，不存令牌值）。
- 若部署确认单副本或客户端不轮换，跨副本锁可由配置关闭；v1 模板为 2 副本，默认启用。

## D5 refresh_token 轮换与安全回写

Google 对部分客户端类型/策略会在刷新响应中返回新的 `refresh_token`（RFC 6749 §6 允许授权服务器轮换）。处理顺序：

1. 刷新响应经 schema 校验：必须有 `access_token`、`expires_in`；`refresh_token` 可选。响应体在任何日志输出前过 `redactText`（`refresh_token` 正则已存在，需补 JSON 嵌套与 `client_secret` 模式测试）。
2. 若未返回新 refresh_token：只更新内存 access token，不动 Secret。
3. 若返回新值且与当前不同：先更新内存（保证当前 Pod 立即获得最新态），再由 `SecretTokenWriter` 回写。回写用 Kubernetes API：`GET` 取 resourceVersion → `patch` 仅更新 `refresh_token` 与注解 `rotated-at`/`credential-status`（merge patch，避免覆盖其他键）→ 409 时重读重试有限次。
4. 回写失败（RBAC 403、API 不可用、冲突耗尽）：不删除、不清空 Secret 旧值；内存保留新 refresh_token 继续服务；按退避重试回写；发 `rotation_persist_failed` 审计事件与指标。告警触发人工介入：若 Pod 在回写成功前重启，Secret 中旧 refresh_token 可能已被 Google 失效，此时按 `invalid_grant` 走重新授权；runbook 写明该窗口与处置。
5. 可选保守策略（实施时经任务 0 路线特性确认后选）：回写时把旧值暂存到同一 Secret 的 `refresh_token_previous` 键（同一加密边界、同一 RBAC），保留一个可回退窗口；该键不挂载进容器、不进日志，确认新值稳定后由回写器清除。是否启用在 design 实施清单中按路线 A/B 的实际轮换行为决定，规格只要求「不丢旧态」语义（旧值在确认持久化前不得被删除或置空）。

## D6 失败模式、退避与降级

| 失败 | 判定 | 运行时行为 | 可观测/降级 |
|:---|:---|:---|:---|
| 令牌临期，刷新成功 | 200 + expires_in | 换新 access token，必要时走 D5 | `refresh_total{result=success}`、到期 gauge 重置 |
| 网络错误/超时/5xx/429 | fetch throw、AbortTimeout、5xx | 指数退避加抖动（1s 起，上限 300s）；旧 token 未过期继续服务 | `result=network/timeout/http_5xx/http_429`、连续失败 gauge；add-observability-stack 对连续失败设告警 |
| 400 `invalid_grant` | 响应错误码 | 进入 `invalid_grant`，慢探测；不做秒级重试风暴 | 高优先级告警加 `invalid_grant` 事件；runbook 重新授权或回退手动四步 |
| 400 其他（如 invalid_client） | 响应错误码 | 配置类错误，停止重试，标记 `config_error` | 告警；检查 client_id/secret/路线 |
| 凭据文件缺失/被删 | 文件读取 ENOENT/空 | `revoked_local`/`unconfigured`，fail-closed | 指标状态切换；吊销演练使用 |
| GE 上游 401 但 token 未过期 | `upstream_status_401` | 强制刷新一次后按现有重试预算重试 | 复用现有 error_class 与访问日志 |
| Secret 回写失败 | K8s API 错误 | D5 第 4 点 | `rotation_persist_failed` 事件/指标 |
| 出海代理不可达 | 连接失败 | 归入网络错误退避 | 与 harden-egress-network/代理监控共用 |

降级路径：保留现有 `StaticTokenCredentialProvider` 与 `GE_BEARER_TOKEN` 配置。刷新运行时整体异常或 OAuth 凭据失效且短期无法修复时，运维按 README 手动四步取短期 access token 写入 `GE_BEARER_TOKEN`（或临时挂回静态 Secret）并 rollout restart；新镜像必须同时支持两种 provider，切换由「是否存在 OAuth 凭据目录/显式 provider 选择变量」决定，确保回滚不需要回退镜像版本（镜像回退仍是最终手段，旧 yaml 在 git 历史保留）。

## D7 审计、吊销与离职生命周期

审计事件：刷新成功/失败、进入 `invalid_grant`、轮换发生、轮换回写失败、本地凭据擦除/吊销检测，均发结构化日志事件，事件名与字段先在 `shared/contracts` 新增凭据生命周期事件 schema（建议名 `ge_credential_lifecycle`，event/action 枚举为 `refresh_succeeded`、`refresh_failed`、`invalid_grant`、`token_rotated`、`rotation_persist_failed`、`credential_revoked_local`；最终以 contracts 评审登记为准，代码 MUST NOT 私造未登记名称）。事件字段只含身份引用（`identity_id`）、Secret/卷引用（namespace/name，不含键值）、状态、原因码、时间戳、correlation/attempt 关联；schema MUST 沿用禁存字段校验，拒绝令牌、client_secret、邮箱明文（身份 ID 用不透明标识；如需邮箱仅出现在集群外 runbook 核对表）。

吊销技术流程（README runbook，每步给命令占位与预期结果，禁止命令打印真实令牌）：

1. Google 侧失效令牌对二选一：在受控机器用 `POST https://oauth2.googleapis.com/revoke`（token 从 Secret/受控文件读取，命令输出只打印 HTTP 状态）；或由管理员在 Google 管理台/账号安全页撤销该 OAuth 客户端授权。撤销后旧 access token 通常在 Google 侧立即失效。
2. 集群侧：`kubectl -n jupiter delete secret assistant-adapter-ge-oauth`（或 patch 清空三个键并把 `credential-status` 标 `revoked`），随后 `kubectl -n jupiter rollout restart deploy/assistant-adapter` 立即清除两副本内存令牌；不重启时 provider 也会在文件缓存 TTL 内检测到删除并 fail-closed。
3. 准入侧：在管理控制台/control-plane 停用该身份对应的 caller key（沿用现有 caller active 能力），阻断 New API 入口流量；如涉及通道二身份目录树冻结，转 add-identity-state-store 的七态枚举（`frozen`），本 change 不写通道二状态。
4. 验证：`/metrics` 中凭据状态为 `unconfigured/revoked`；对话请求返回 credential/502 类错误且 adapter 无成功上游调用；审计事件与 kubectl audit 记录可检索。

员工离职核对清单（README 表格）：Google 账号停用或撤销授权 → 确认 revoke 端点/管理台动作完成 → 删除/清空集群 OAuth Secret 与挂载卷引用 → 停用 caller key 与相关 New API 渠道 → 检查滚动后无残留成功调用 → 归档审计事件与操作人/时间。清单只提供系统侧禁用与审计能力；HR 流程、R10 法务评审、许可回收节奏属组织行动。GE 许可 2027-01-15 续期与 R10 结论在本 change 最终报告登记为组织待办，不立实施任务。

与 add-identity-state-store 的边界：该 change 管通道二（agy 身份授权态目录树、MinIO 备份恢复、身份七态）；本 change 管通道一 GE OAuth 客户端凭据与 token 生命周期。两者共享身份 ID 词汇（contracts `identity-state.ts`）但不共享存储：通道一不写 MinIO/身份目录，通道二不读 `assistant-adapter-ge-oauth`。

## D8 部署迁移、回滚与网络

迁移顺序（批准后）：

1. 合入 contracts 增补并发布/更新 workspace 依赖。
2. 发布同时支持静态与 OAuth provider 的 adapter 新镜像；先不创建 OAuth Secret，部署后行为与现状完全一致（回归门）。
3. 用户完成路线 A 授权（或路线 B 取证后提供 ADC 三字段），用 `kubectl create secret generic assistant-adapter-ge-oauth --from-file=...` 从受控文件灌入，值不经过聊天/仓库/命令行历史明文（用 `--from-file` 而非 `--literal`，文件 0600 用后删除）。
4. apply 含卷挂载、SA/Role 的新模板并滚动；验证主动刷新与 `/metrics`。
5. 稳定运行一个观察周期后，从模板与 Secret 移除 `GE_BEARER_TOKEN`（保留 README 回滚说明与 git 历史中的旧模板）。

回滚：apply 上一版 `assistant-adapter.yaml`（静态 Secret + 环境变量）即恢复手动四步形态；OAuth Secret 可保留不挂载。镜像版本无需回退（双 provider 并存）；若新镜像本身有缺陷，按现有镜像回滚流程切旧 tag（`render.mjs`/渲染件 tag 纪律见部署 README）。

网络：token 端点域名 `oauth2.googleapis.com:443` 与 GE 业务端点 `*.googleapis.com:443` 同域族，试点期直接复用 Secret 中 `HTTPS_PROXY`（海外 Squid 已验证 CONNECT 200），adapter 的 fetch 需确保 token 请求也走同一代理（Node 原生 fetch 不自动读 `HTTPS_PROXY`，现有上游客户端已有代理装配，新 token 客户端 MUST 复用同一 dispatcher/agent 或显式注入；实施任务需核实该装配，避免 token 请求直连失败）。harden-egress-network 落地后，按其设计切换到集群内 egress 代理并在 NetworkPolicy 仅放行该代理到 token 端点；本 change 在 tasks 3.4 留跟踪项，不提前修改 network-policies.yaml（该文件与在途网络 change 协调）。

## D9 可观测性与契约扩展

在 `shared/contracts/src/metrics.ts` 注册表新增（最终名称以评审为准）：

- `jupiter_ge_token_expires_in_seconds`（gauge，标签 `identity_id` 可选；值为剩余秒数，不是令牌内容）。
- `jupiter_ge_credential_refresh_total`（counter，标签 `result`：`success`/`invalid_grant`/`invalid_client`/`timeout`/`network`/`http_4xx`/`http_5xx`）。
- `jupiter_ge_credential_refresh_consecutive_failures`（gauge，无敏感标签）。
- `jupiter_ge_credential_state`（gauge，标签 `state` 取 D2 状态枚举名）。

审计事件 schema 放 `shared/contracts/src/` 新模块（如 `credential-lifecycle-event.ts`）并从 `index.ts` 导出；zod schema 拒绝令牌形态字段（复用/扩充禁存字段测试）。告警规则（连续失败阈值、`invalid_grant` 立即告警、到期 gauge 异常）归 add-observability-stack 的规则体系（该 change 已立项完整四工件，`JupiterGeTokenRefreshFailing` 已在其 tasks 3.16 登记为 blocked-by 本 change）；本 change 先在 contracts 与 adapter 交付原始指标/事件，并在 tasks 4.3 登记向其移交规则草案的任务，不替它写规则文件。

## D5 附：Google OAuth 轮换/时效文档取证（2026-12-29，tasks 0.5 文档版）

来源：developers.google.com identity/protocols/oauth2（总页、native-app、web-server 三页，2026-12-29 查阅；会话留痕见台账）。按 tasks 0.5 口径标注：文档结论有来源与日期，**客户端类型实测仍留组 5 真机验证**，不冒充已验证事实。

1. **默认不轮换**：标准 refresh grant 响应只含 access_token/expires_in/scope/token_type；新 refresh_token 仅在首次授权（access_type=offline）或 prompt=consent 重授权时签发。⇒ D5 回写实现保留为防御兜底（运行时与 SecretWriter 已实现并测试），真机预期记「未观察到轮换」（5.4 条件分支）。
2. **发布状态与时效**：External + Testing 发布状态的 refresh_token 7 天过期（scopes 仅 userinfo 集合除外）；长期令牌需 Internal（Workspace）或 Production 发布。另有每账号每 OAuth client 100 枚 refresh_token 上限。⇒ 组 0 用户操作必须确认 consent 发布状态，README 灌入章节已含该核对项。
3. **revoke 语义**：POST /revoke（token 参数，form-urlencoded）200 成功 400 失败；撤销 access token 会连带撤销对应 refresh token；撤销「might take some time before full effect」。⇒ 吊销 runbook 已写「两层动作缺一不可」并按非瞬时口径验证（不应假设 Google 侧即时生效）。
4. **invalid_grant 成因族**：撤销、6 个月未用、改密（Gmail scopes）、超 100 枚、时限授权到期、会话控制策略（error_subtype=invalid_rapt）。⇒ runbook 排障按此清单核对；本 change 运行时统一进 invalid_grant 失效态慢探测。
5. **路线 B 适用性补证（2026-12-29 二次核实）**：gcloud authorized_user 用的 OAuth client 是 Google 官方 Cloud SDK 客户端，归属 Google 自有项目，用户无法改其发布状态；Testing 7 天规则按条文绑定「用户自有项目的 External+Testing consent screen」，对它不成立——未找到明文豁免页，留真机观察点（若约 7 天出现 invalid_grant 即重估）。revoke 反向连带：撤销 refresh token 按 RFC 7009 §2.1 SHOULD 连带失效同 grant 派生的 access token，故运维回收凭据不得以 access token 调 revoke（会连 refresh token 一起失效）。官方 google-auth-library 对轮换的防御语义是「响应带了新 refresh_token 就替换、没带就沿用」，与 D5 回写实现同型。

## Risks / Trade-offs

- [路线裁决延迟，手动四步继续依赖单机与人] → 闸门要求用户书面拍板；本 change 把路线中立实现与路线操作拆开，裁决后只需组 0 凭据操作与组 2/3 实施。
- [路线 B 条款解释风险] → 第 0 组官方条款取证加用户书面确认；未确认默认推荐 A。
- [refresh_token 轮换加双副本互踩导致 invalid_grant] → 进程单飞加 Redis 锁加乐观并发回写；D5 保留旧值与 `refresh_token_previous` 可选回退；故障演练覆盖。
- [回写窗口内 Pod 重启丢新 refresh_token] → 旧值不清空、失败告警、runbook 重新授权；窗口概率低（刷新约每小时一次、回写为秒级），如实标注。
- [Secret 写权限扩大攻击面] → 独立 Secret、resourceNames 限定、Role 仅 get/update/patch、不授 list；轮换不启用时省略 RBAC。
- [Node fetch 不走 HTTPS_PROXY 导致 token 请求直连失败] → 复用现有上游代理 dispatcher，单测用注入 fetch 覆盖代理装配路径，真机首验确认 Squid 日志出现 token 端点 CONNECT。
- [凭据泄露到日志/错误体] → redact 先补测试再实现；token 端点错误体只记录 Google 标准 error 码与描述（不含请求体）；错误响应经统一 redactText；评审检查任何 `console.log` 不打印请求配置。
- [契约共享包并行修改冲突] → contracts 增补任务排在实施第 1 组并与 add-observability-stack 等 change 串行合并；合并后双跑 `openspec validate --strict` 与 contracts 测试。
- [吊销后内存 access token 最长残留约 1 小时] → Google revoke 使令牌在服务端立即失效，加 rollout restart 清内存；runbook 明确两层动作缺一不可。
- [未来多身份与本单身份设计不一致] → 身份引用与 Secret 命名已带 identity-id 标签；多 Secret 选择/池化归调度 change，本 change 不提前抽象过度。

## Migration Plan

批准后按 tasks 顺序：组 0 路线裁决与授权（BLOCKED-ON-USER）→ 组 1 契约与配置 → 组 2 运行时与单测 → 组 3 部署模板/README/迁移 → 组 4 吊销与离职 → 组 5 测试与真机验收。上线采用 D8 的「新镜像双 provider 先行、OAuth Secret 后挂、观察后删静态令牌」三步；回滚为 apply 旧模板恢复 `GE_BEARER_TOKEN` 加手动四步。

## 验证策略

- 本地单测（mock OAuth 端点，注入 fetch）：到期前刷新、未到期不刷新、并发单飞、expires_in 解析、refresh_token 轮换与 SecretWriter 成功/409/403、400 invalid_grant 终态、网络超时与退避、文件删除 fail-closed、redact（请求体/响应体/嵌套 JSON/client_secret）、Redis 锁互斥与释放。
- fastify inject：mock token 端点加 mock GE 上游，断言请求携带新 Bearer、刷新期间并发请求行为、`/metrics` 指标与健康状态不含密钥。
- 静态校验：`openspec validate add-ge-credential-refresh --strict`；模板 YAML 解析；脚本 `--help`/dry-run（若新增）。
- 真机验收全部 BLOCKED-ON-USER：真实 Google 刷新一次（只记录状态码、expires_in 剩余分钟与指标，不打印令牌）、轮换验证（仅当所选路线实际返回新 refresh_token）、故意作废 refresh_token 的告警与手动降级演练。禁止任何代理或子代理自动提取 agy 凭据或在未批准时触集群。

## Open Questions

- 路线 A 的 OAuth client 类型选 Installed（loopback/PKCE）还是 Web（需重定向 URI 与服务端回调）：倾向 Installed 加本机一次性授权，实施组 0 根据用户 GCP 项目与组织策略确认。
- 路线 A consent screen 发布状态（Internal / External Testing / Production）与 refresh_token 有效期：组 0 以 Google 官方当前文档取证，Testing 模式 7 天有效期的说法需复核后写入 README。
- 所选客户端是否实际轮换 refresh_token：组 5 真机观察后决定 D5 回写与 `refresh_token_previous` 策略是否默认启用。
- 告警规则落地节奏：依赖 add-observability-stack 实施落地（已立项完整四工件，GE 凭据告警已在其 tasks 登记 blocked）；在此之前 adapter 侧指标与日志先就位，告警可先用现有集群告警手段临时承接（由用户/运维决定，不属本 change 实施动作）。
- 凭据登记是否需要控制面数据库表：v1 用 Secret 标签/注解加 README 清单；多身份池化立项时再决定表结构，且仍只存身份 ID 与卷引用。
