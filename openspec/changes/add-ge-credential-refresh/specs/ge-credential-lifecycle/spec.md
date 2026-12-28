# Spec Delta

## Purpose

规定通道一（GE streamAssist 经 assistant-adapter）OAuth 凭据的全生命周期行为：路线合规门、access token 到期前无感刷新、凭据只经挂载 Secret 卷供给且不入数据库与日志、刷新失败的退避与安全降级告警、refresh_token 轮换不丢态、吊销即时生效与审计，以及部署迁移回滚和对 egress、可观测性、身份状态存储的依赖边界。

## ADDED Requirements

### Requirement: 路线合规门

自动刷新运行时 SHALL 与 OAuth 客户端路线中立：token 端点、client_id、client_secret、refresh_token 全部来自配置与挂载文件，代码 MUST NOT 内置任何 OAuth 客户端密钥。用户书面拍板路线并在 change design 裁决记录留痕前，系统 MUST NOT 实现或启用从 agy 钥匙串、agy 登录态文件或 agy 二进制提取 refresh_token/client_secret 的自动流程，MUST NOT 把借用 Antigravity 客户端凭据（Virgo T5「令牌外用」禁止项一）作为支持路线。路线 C 仅在用户书面承担合规风险且 Virgo 裁决更新后才可重新立项。

#### Scenario: 未裁决时 T5 路线不可用

- **WHEN** design 路线裁决记录为空且部署未显式提供自有 OAuth 客户端凭据
- **THEN** 仓库与部署模板不含从 agy 二进制或钥匙串提取凭据的脚本、代码与步骤，自动刷新不启动，系统维持现有静态令牌形态

#### Scenario: 同一运行时消费任意选定路线

- **WHEN** 运维把选定路线签发的 client_id、client_secret、refresh_token 放入规定 Secret 卷
- **THEN** 同一刷新运行时无需按路线改代码即可完成 refresh grant，差异只存在于凭据来源与授权操作文档

#### Scenario: 裁决留痕才可实施

- **WHEN** 检查实施任务的解锁条件
- **THEN** tasks 第 0 组存在用户书面路线与日期记录；若选路线 C，还必须存在用户风险承担声明与 Virgo T5 裁决更新记录，否则实施任务保持阻塞

### Requirement: 到期前主动刷新与并发单飞

系统 SHALL 在 access token 到期前主动刷新，提前量可配置且缺省为 300 秒，刷新成功后不重启进程即可让后续上游请求使用新令牌。同一进程内并发取令牌 MUST 单飞：多个调用在令牌临期或过期时共享同一次刷新结果，令牌端点只收到一次请求。token 端点缺省为 `https://oauth2.googleapis.com/token`，MUST 可经配置替换为测试 mock 端点，刷新请求 MUST 复用现有代理出海装配。

#### Scenario: 临期主动刷新且不重启生效

- **WHEN** 缓存 access token 的剩余有效期低于提前量，且有请求调用 `getBearerToken`
- **THEN** provider 向 token 端点发起一次 `grant_type=refresh_token` 请求，成功后该请求与后续上游请求携带新 access token，Pod 不重启

#### Scenario: 并发刷新单飞

- **WHEN** 十个并发请求在令牌临期时同时取令牌
- **THEN** token 端点只收到一次刷新请求，十个调用得到同一枚新令牌，不出现十次刷新风暴

#### Scenario: 未到提前量不刷新

- **WHEN** 缓存令牌剩余有效期高于提前量
- **THEN** 不发起网络刷新，直接返回缓存令牌，也不产生刷新指标计数

### Requirement: 凭据挂载供给与存储日志红线

client_id、client_secret、refresh_token MUST 从挂载的 Kubernetes Secret 卷文件读取，目录与键名可配置且有缺省值。凭据 MUST NOT 写入 PostgreSQL、Redis 等数据库的明文列，MUST NOT 进入日志、指标标签、错误消息或对外错误体。系统 SHALL 对 token 端点请求体、响应体与异常文本沿用并扩充 `redact.ts` 脱敏（覆盖 refresh_token、client_secret、`ya29.` 令牌与 Authorization 头），新增脱敏模式 MUST 先有失败测试。仓库模板与测试夹具 MUST 只含占位符或合成假令牌。

#### Scenario: 从挂载卷读取并感知更新

- **WHEN** Secret 卷中的 client_id、client_secret、refresh_token 三个键文件就位
- **THEN** provider 从文件读取凭据；文件内容更新后在短 TTL 缓存周期内被重新加载，无需重启进程

#### Scenario: 刷新全程不泄露凭据

- **WHEN** 刷新成功、刷新失败或 token 端点返回错误，系统输出日志、指标、审计事件或错误响应
- **THEN** 其中不出现 client_secret、refresh_token、access token 明文，敏感值呈现为 `[REDACTED]` 或仅记录非敏感状态与标准错误码

#### Scenario: 数据库无 OAuth 明文

- **WHEN** 检查控制面数据库、Redis 键与审计事件 schema
- **THEN** 只存在身份 ID、Secret/卷引用、状态与时间戳，不存在 OAuth 令牌与 client_secret 字段，Redis 锁只含随机持有者标识

### Requirement: 刷新失败退避、安全降级与告警

刷新失败时系统 SHALL 按错误类型退避重试：网络错误、超时、5xx 与 429 适用指数退避加抖动并设上限，旧 access token 仍有效期间继续提供服务。旧令牌过期且刷新未恢复时 MUST fail-closed，不发送无有效凭证的上游请求，并返回可区分的 credential 类错误。收到 HTTP 400 `invalid_grant` 或 `invalid_client` 时 MUST 进入独立失效状态、停止高频重试并产生高优先级告警事件。系统 SHALL 暴露刷新结果计数、连续失败次数与令牌剩余有效期指标，指标与事件名 MUST 先在 platform-contracts 登记；告警规则归 add-observability-stack，手动四步续期 MUST 保留为降级 runbook。

#### Scenario: 瞬时失败退避且旧令牌继续服务

- **WHEN** token 端点连续超时，但当前 access token 尚未过期
- **THEN** 上游请求继续使用旧令牌并成功，后台按退避节奏重试，指标记录 timeout 结果与连续失败次数

#### Scenario: invalid_grant 进入终态并告警

- **WHEN** token 端点返回 400 且错误码为 `invalid_grant`
- **THEN** provider 标记凭据失效并按慢探测间隔重试，不产生秒级重试风暴，日志事件与指标可被告警规则捕获，runbook 指引重新授权或手动四步降级

#### Scenario: 过期后刷新失败安全失败

- **WHEN** 旧 access token 已过期且刷新持续失败
- **THEN** 系统不携带失效或空令牌强行请求 GE，调用返回 credential 类错误，台账 errorClass 能区分刷新失败与普通上游 401

### Requirement: refresh_token 轮换安全与多副本互斥

刷新响应包含新 refresh_token 时，系统 SHALL 以新值替换内存旧值，并 MUST 经 Kubernetes API 对指定 Secret 做带 resourceVersion 乐观并发的回写，或经具备该 Secret 写权限的 sidecar/助手回写；RBAC MUST 最小化为仅对该 Secret 的 get/update/patch。回写失败时 MUST 保留 Secret 中旧 refresh_token 不被删除或置空，运行期继续使用内存新值并重试回写、发出告警，MUST NOT 出现新旧令牌皆失。多副本部署 MUST 以进程内单飞加跨副本互斥（复用现有 Redis 短锁或等价选主，锁内不存令牌）避免并发轮换互踩。

#### Scenario: 轮换成功并持久化

- **WHEN** 刷新响应返回与当前不同的 refresh_token，且 Secret 写权限与并发检查正常
- **THEN** Secret 中该键与轮换注解被原子更新，之后 Pod 删除重建能从挂载卷读取新 refresh_token 继续工作

#### Scenario: 回写失败不丢旧态

- **WHEN** 新 refresh_token 回写遇到 409 重试耗尽、403 或 Kubernetes API 不可用
- **THEN** Secret 旧值保持不变且不被清空，内存新令牌继续服务，系统按退避重试回写并发出 `rotation_persist_failed` 事件与指标

#### Scenario: 两副本并发轮换互斥

- **WHEN** 两个 adapter 副本同时需要刷新且响应会轮换 refresh_token
- **THEN** 仅持锁副本执行刷新与回写；非持锁副本 MUST NOT 与持锁副本并发用同一 refresh_token 刷新，等待后从 Secret 卷或短 TTL 缓存取得结果。持锁副本回写前崩溃的兜底（锁超时接管、只读刷新、失效态告警与 runbook 重新授权）不属本场景保证，由回写失败与降级要求承接

### Requirement: 吊销即时生效与审计留痕

系统 SHALL 支持通道一 OAuth 凭据吊销流程：Google 侧经 revoke 端点或管理台撤销授权，集群侧删除或清空对应 Secret 并重启工作负载以立即清除内存令牌，随后停用对应 caller 密钥或冻结调用方。吊销完成后 MUST NOT 再有携带该凭据的成功上游调用；仅删除 Secret 时 provider 也 MUST 在文件缓存周期内检测到凭据消失并 fail-closed。吊销与刷新生命周期事件 MUST 使用 platform-contracts 登记的事件名与 schema，缺契约时先扩展 `shared/contracts`，MUST NOT 私造事件名。员工离职核对清单（账号停用、授权撤销、Secret/卷清除、caller 停用、审计归档）由部署 runbook 提供；流程合规、R10 法务评审与 GE 许可续期属组织行动，不在本 capability 自动化范围。

#### Scenario: 吊销后请求被拒且上游令牌失效

- **WHEN** 运维执行吊销 runbook：Google revoke、删除 OAuth Secret、rollout restart
- **THEN** Google 侧旧令牌对立即失效，滚动完成后 adapter 内存无可用令牌并以 credential 错误安全失败，审计事件记录吊销检测与操作引用且不含令牌明文

#### Scenario: 不重启也能在缓存周期内阻断

- **WHEN** Secret 被删除但 Pod 尚未重启
- **THEN** provider 在文件短 TTL 到期后擦除内存令牌并进入 unconfigured/revoked 状态，后续请求 fail-closed，不继续使用已删除凭据

#### Scenario: 离职清单与登记红线可执行

- **WHEN** 运维按 README 离职核对清单操作
- **THEN** 账号侧、集群侧、准入侧、审计侧每步均有命令占位与预期结果，全程不需要打印真实令牌；任何登记位置只保存身份 ID 与 Secret/卷引用

### Requirement: 部署迁移、回滚与外部依赖边界

部署 SHALL 提供静态 `GE_BEARER_TOKEN` 与 OAuth 刷新 Secret 并存的迁移路径：新版本同时保留静态 provider 与刷新 provider 并按配置选择，OAuth 凭据缺失时可回退静态 provider。模板 MUST 新增独立 OAuth Secret、只读卷挂载、凭据目录与刷新参数、最小 RBAC 与专用 ServiceAccount。token 端点网络 SHALL 在 harden-egress-network 实施前沿用现有 `HTTPS_PROXY`，该 change 落地后切换到其 egress 代理与 NetworkPolicy。手动四步续期 MUST 在 README 保留为降级 runbook。通道二 agy 身份授权态与 MinIO 归 add-identity-state-store，本 capability MUST NOT 写入其身份目录或存储。

#### Scenario: 并存迁移不中断服务

- **WHEN** 先部署支持双 provider 的新镜像（未挂 OAuth Secret），再创建 OAuth Secret 并 apply 卷挂载模板完成滚动
- **THEN** 第一步后行为与现状一致，滚动期间旧静态令牌仍可兜底，滚动完成后刷新 provider 生效，全程无人工取令牌操作

#### Scenario: 回滚到手动续期形态

- **WHEN** 运维 apply 旧版模板并恢复 `GE_BEARER_TOKEN` 静态配置
- **THEN** 系统回到静态令牌加手动四步续期形态，OAuth Secret 可保留或删除而不影响回滚后运行，镜像无需回退

#### Scenario: egress 与身份存储边界清晰

- **WHEN** harden-egress-network 与 add-identity-state-store 尚未实施
- **THEN** 刷新流量经现有 HTTPS_PROXY 出海且 README 标注临时依赖，本 change 不修改网络策略文件、不写通道二身份目录树与 MinIO，只在任务中保留对接跟踪项
