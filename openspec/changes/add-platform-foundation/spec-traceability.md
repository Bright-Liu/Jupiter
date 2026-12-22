# add-platform-foundation 全量规格追踪表（实施计划 Task 10 Step 2）

- 日期：2026-12-22
- 覆盖范围：`specs/caller-access/spec.md` 与 `specs/platform-operations/spec.md` 的全部 Requirement 与 Scenario，逐条对应自动化测试（精确到文件与用例名）或标注外部验收。
- 复核方式：在 `services/seat-router/` 执行 `npm test`（单元 176 通过）与 `DATABASE_URL=… REDIS_URL=… npm run test:integration`（集成 167 通过）；多副本演练见同目录 `verification-report.md`。
- 标记约定：「通过」= 自动化测试覆盖且全量检查通过；「E6 外部验收」= 需要真实 New API 现场环境，属实施计划 Task 11 / tasks 第 8 组，尚未执行，未标通过。「C1 缺陷」（演练发现的 PG Pool 无 error 监听导致连接被杀时进程崩溃）已由 fix round 1 修复并补回归测试，相关行已按修复后结论标注，缺陷细节见 verification-report.md 第 6 节。

## caller-access spec

### Requirement: 接入方独立登记

| Scenario | 追踪 | 结果 |
| :--- | :--- | :--- |
| 登记新实例 | `test/integration/admin-api.test.ts`「POST /callers 创建并写入含来源 IP 与关联 ID 的审计行」；`test/integration/caller-service.test.ts`「creates an enabled caller with initial model patterns and audits caller.create」 | 通过 |
| caller_id 重复 | `admin-api.test.ts`「409：重复 caller_id 与物理删除被拒绝」；`caller-service.test.ts`「rejects a duplicate caller_id with 409 caller_conflict and leaves the original untouched」 | 通过 |
| 停用接入方 | `test/integration/admission-pipeline.test.ts`「停用的接入方（有效 key）→ 403 caller_disabled，先于 RPM/并发」；`caller-service.test.ts`「audits the enabled → disabled status transition」；多副本「停用跨副本立即生效：两个副本都 403 caller_disabled」；演练收尾停用实测 403 | 通过 |
| （MUST）caller_id 唯一且创建后不可修改 | `test/unit/caller-validation.test.ts`「rejects caller_id changes (caller_id 创建后不可改)」 | 通过 |
| （MUST）不映射员工身份、不存员工邮箱与 New API 令牌 | 数据模型不含相关字段：`test/integration/migrations.test.ts`「columns match the data model defined in design.md §2」 | 通过 |

### Requirement: APIKey 生命周期

| Scenario | 追踪 | 结果 |
| :--- | :--- | :--- |
| 创建 APIKey（明文只出现一次，之后只见前缀） | `admin-api.test.ts`「POST keys 返回一次性明文且响应不含哈希；GET keys 只含元数据字段」；`caller-service.test.ts`「returns the one-time plaintext while storing only hash and prefix」；`test/unit/api-keys.test.ts`（高熵格式、SHA-256 哈希、前缀、审计白名单 14 用例） | 通过 |
| 双 key 轮换 | 平台侧：`caller-service.test.ts`「keeps two active keys concurrently valid for one caller（双 key 轮换窗口）」；`caller-auth.test.ts`「401 caller_api_key_invalid：已吊销的 key（其他有效 key 不受影响）」；`verification-report.md` §3（真实服务双活轮换演练）。New API 渠道切换环节 | E6 外部验收（渠道切换部分） |
| 吊销泄露的 key | `caller-service.test.ts`「revokes the targeted key immediately and audits the transition without touching the sibling key」；`admission-pipeline.test.ts`「吊销跨副本立即生效：不依赖缓存，两个副本都 401」 | 通过 |
| 过期 key | `caller-auth.test.ts`「401 caller_api_key_invalid：已过期的 key（不进入模型授权与坐席调度）」；`caller-service.test.ts`「stores an optional expiry and exposes it via listKeys」 | 通过 |

### Requirement: Bearer 鉴权与错误响应

| Scenario | 追踪 | 结果 |
| :--- | :--- | :--- |
| 缺少凭证 | `caller-auth.test.ts`「401 caller_api_key_required：缺失 Authorization 头」；`admission-pipeline.test.ts`「无凭证 → 401 caller_api_key_required，下游未执行」 | 通过 |
| 无效凭证 | `caller-auth.test.ts`（未知 key、已吊销、格式错误三用例，均 401 且不调下游） | 通过 |
| 停用接入方的有效 key | `caller-auth.test.ts`「403 caller_disabled：停用接入方的有效 key」 | 通过 |
| （MUST）OpenAI 兼容 error 对象、稳定码、关联 ID；防枚举；不记录完整 key | `test/unit/errors.test.ts`「returns the AppError status with the unified error body and echoed request id」；`caller-auth.test.ts`「401 消息不区分『key 不存在 / 哈希不匹配 / 吊销 / 过期』，且不回显提交内容（spec：防枚举）」；`test/unit/redact.test.ts`（Authorization/sk-seat 全量脱敏 14 用例）；`test/integration/metrics.test.ts`「请求日志含关联 ID 且无 Authorization」 | 通过 |

### Requirement: 模型与通道授权

| Scenario | 追踪 | 结果 |
| :--- | :--- | :--- |
| 允许的模型（`agy-gemini-*` 场景） | `test/integration/model-access.test.ts`「allows a model inside an authorized family prefix（spec：agy-gemini-* 场景）」 | 通过 |
| 未授权的模型 | `model-access.test.ts`「rejects an unauthorized model with 403 model_not_allowed（spec：ge-assistant-* 场景）」；`admission-pipeline.test.ts`「未授权模型 → 403 model_not_allowed，且先于 RPM」 | 通过 |
| 查询可用模型 | `model-access.test.ts`「GET /v1/models（只返回本接入方被授权的模型）」4 用例（精确/族/空列表/不含他人授权） | 通过 |
| （MUST）授权检查先于坐席选择与上游额度消耗 | `admission-pipeline.test.ts` Step 3 顺序用例组（所有拒绝发生在下游之前，双重受限用例钉死顺序） | 通过 |

### Requirement: 来源网络限制

| Scenario | 追踪 | 结果 |
| :--- | :--- | :--- |
| 来源在白名单内 | `test/unit/source-ip.test.ts`「allows a source inside the configured CIDR（spec：10.20.0.0/16 场景）」；`caller-auth.test.ts`「200：来源属于白名单网段；可信代理场景按解析后的客户端地址判断」 | 通过 |
| 来源不在白名单内 | `caller-auth.test.ts`「403 source_ip_not_allowed：来源不在白名单」；`admission-pipeline.test.ts`「来源 IP 不在白名单 → 403 source_ip_not_allowed」 | 通过 |
| 伪造转发头 | `source-ip.test.ts`「ignores X-Forwarded-For when the peer is not a trusted proxy（spec：伪造转发头场景）」；`admin-api.test.ts`「审计 source_ip 忽略非可信对端的伪造 XFF，按真实对端地址记录」 | 通过 |

### Requirement: 每分钟请求数限制

| Scenario | 追踪 | 结果 |
| :--- | :--- | :--- |
| 未超过 RPM | `test/integration/rpm-limiter.test.ts`「limit=2：前两次 allowed，第三次 rejected」（通过路径含在用例内） | 通过 |
| 超过 RPM | `rpm-limiter.test.ts`「超限：429 caller_rpm_limit_exceeded，Retry-After 透传脚本给出的秒数」；`admission-pipeline.test.ts`「RPM 超限 → 429 + 秒级 Retry-After，先于并发检查」 | 通过 |
| （MUST）计数跨副本共享 | `rpm-limiter.test.ts`「两个独立 limiter 实例（独立连接）共享同一 Redis key」；`admission-pipeline.test.ts`「RPM 跨副本共享：A、B 交替消耗同一窗口，超限后两个副本都 429」；`verification-report.md` §1（镜像双实例演练） | 通过 |

### Requirement: 并发回合限制

| Scenario | 追踪 | 结果 |
| :--- | :--- | :--- |
| 并发名额释放 | `test/integration/concurrency-limiter.test.ts`「release 释放名额…释放后新请求通过（spec「并发名额释放」）」；`admission-pipeline.test.ts` 生命周期三态（正常结束/抛错/客户端 abort 释放租约） | 通过 |
| 超过并发上限 | `concurrency-limiter.test.ts`「limit=1：第一个 acquire allowed…第二个 rejected 且 retryAfter>=1」；`admission-pipeline.test.ts`「并发超限 → 429 caller_concurrency_limit_exceeded + Retry-After」 | 通过 |
| 服务实例崩溃后的租约恢复 | `concurrency-limiter.test.ts`「崩溃回收：持有租约的进程『崩溃』未 release，TTL 过后下一次准入自动清理」；「混合场景：崩溃租约与存活租约同键共存，字段级过期清理」 | 通过 |
| （MUST）限制跨副本生效 | `concurrency-limiter.test.ts`「两个独立 limiter 实例（独立连接）共享同一 hash」；`admission-pipeline.test.ts`「并发跨副本共享：A 的悬挂请求占位，B 看到 429；A 结束后 B 通过」；`verification-report.md` §2 | 通过 |

### Requirement: 请求关联与审计维度

| Scenario | 追踪 | 结果 |
| :--- | :--- | :--- |
| 生成关联 ID | `test/unit/correlation.test.ts`（合法采纳、缺省生成、非法替换、长度边界、两响应头一致共 10 用例） | 通过 |
| 拒绝请求也带关联 ID | `correlation.test.ts`「correlation hook on error responses」两用例；`admission-pipeline.test.ts`「拒绝响应都携带关联 ID 响应头」 | 通过 |
| 多实例隔离（会话粘滞按 caller_id 隔离） | 限额与租约维度：`rpm-limiter.test.ts`「不同 caller 的窗口互不影响」、`concurrency-limiter.test.ts`「不同 caller 的租约互不影响」。会话粘滞命名空间属坐席调度（dispatch）范畴，一期未实现，无粘滞可验 | 部分通过；粘滞命名空间随 dispatch change 验收 |
| （MUST）日志/指标带 caller_id 与关联 ID | `test/integration/metrics.test.ts`（401/403/429/501 各用例断言 caller_id 归因与 correlation_id） | 通过 |

### Requirement: 准入基础设施故障

| Scenario | 追踪 | 结果 |
| :--- | :--- | :--- |
| Redis 不可用 | `rpm-limiter.test.ts`「存储抛错：503 admission_store_unavailable + Retry-After: 5，不调用下游」；`concurrency-limiter.test.ts`「真实 Redis 不可达：acquire 快速失败」；`admission-pipeline.test.ts`「Redis 断开 → 503；同一进程重连 → 恢复」；`verification-report.md` §5（镜像实例实测 503 + 自愈） | 通过 |
| PostgreSQL 不可用 | `caller-auth.test.ts`「503 admission_store_unavailable：鉴权库不可达时拒绝并携带 Retry-After」；`admission-pipeline.test.ts`「PG 查询失败（注入）→ 503…恢复后无需重启」「PG 真实不可达 → 503 快速返回」；`pg-pool-resilience.test.ts` 2 用例（连接被杀不崩溃 → 503 fail closed → 同进程自愈） | 通过（含 fix round 1 补的 TCP 级回归；镜像复跑见 verification-report.md §5） |

## platform-operations spec

### Requirement: 独立数据模型与迁移

| Scenario | 追踪 | 结果 |
| :--- | :--- | :--- |
| 全新环境初始化 | `test/integration/migrations.test.ts`「migrating an empty database creates the four platform tables and bookkeeping only inside seat_control」；「npm run migrate books migrations into seat_control so getMigrationStatus reports no pending」 | 通过 |
| 重复执行迁移 | `migrations.test.ts`「second migrate run is a no-op and leaves the bookkeeping table unchanged」；镜像内一次性迁移复跑实测 `No migrations to run!`（task-10 报告 §镜像冒烟） | 通过 |
| 与 New API 共用实例 | `migrations.test.ts`「every platform pool connection is pinned to search_path = seat_control」；「platform connections cannot resolve New API tables (public.users invisible in a transaction)」 | 通过 |

### Requirement: 管理员鉴权与角色

| Scenario | 追踪 | 结果 |
| :--- | :--- | :--- |
| 管理员修改配置 | `admin-api.test.ts`「PATCH 修改限额且审计含修改前后值（spec：修改限额场景）」 | 通过 |
| 运维只读 | `admin-api.test.ts`「ops 可读接入方，但写操作 403 且不产生任何配置变更（spec：运维只读）」；「403：审计查询仅 admin 可用」 | 通过 |
| 使用接入方 key 访问管理 API | `admin-api.test.ts`「401：接入方 APIKey 不是管理员凭证」；`caller-auth.test.ts`「401 caller_api_key_invalid：ADMIN_TOKEN 不能打开接入方路由」 | 通过 |

### Requirement: 接入方管理 API

| Scenario | 追踪 | 结果 |
| :--- | :--- | :--- |
| 修改限额 | `admin-api.test.ts`「PATCH 修改限额且审计含修改前后值」；`caller-service.test.ts`「audits RPM and concurrency changes with both old and new values」 | 通过 |
| 查询 key 列表 | `admin-api.test.ts`「GET keys 只含元数据字段」；`caller-service.test.ts`「passes key metadata through scoped to one caller without any plaintext material」 | 通过 |
| 物理删除被拒绝 | `admin-api.test.ts`「409：重复 caller_id 与物理删除被拒绝（提示停用）」 | 通过 |

### Requirement: 管理操作审计

| Scenario | 追踪 | 结果 |
| :--- | :--- | :--- |
| 轮换密钥 | `caller-service.test.ts`「revokes the targeted key immediately and audits the transition」；`admin-api.test.ts`「POST /callers 创建并写入含来源 IP 与关联 ID 的审计行」；`test/unit/api-keys.test.ts`「apiKeyAuditData（审计字段白名单）」 | 通过 |
| 修改模型授权 | `caller-service.test.ts`「replaces model patterns and audits the before and after lists」 | 通过 |
| （MUST）审计不含密钥/哈希/凭证；只追加 | `admin-api.test.ts`「审计响应不包含任何密钥明文或哈希字段」；`test/integration/repositories.test.ts`「rejects UPDATE on admin_audit」「rejects DELETE on admin_audit」 | 通过 |

### Requirement: 健康检查与就绪状态

| Scenario | 追踪 | 结果 |
| :--- | :--- | :--- |
| 进程存活但依赖故障 | `test/integration/health.test.ts`「Redis 故障注入：live 仍 200、ready 503」「PG 故障注入」「PG 与 Redis 同时故障：ready 503，live 不受影响」；`pg-pool-resilience.test.ts`（PG TCP 级断连进程存活）；`verification-report.md` §5 复跑实测 | 通过 |
| 依赖恢复 | `health.test.ts`「恢复后同一进程 ready 回 200，无需重启」（注入式）；Redis 真实断连恢复实测同结论；`pg-pool-resilience.test.ts` 同进程自愈用例 | 通过（Redis 与 PG 两条路径均有实测） |
| （MUST）503 响应不含连接串/密码/堆栈 | `health.test.ts`「就绪检查 503 响应体不含连接串、密码、错误消息或堆栈」 | 通过 |

### Requirement: 可观测与敏感信息保护

| Scenario | 追踪 | 结果 |
| :--- | :--- | :--- |
| 鉴权失败日志（含关联 ID/来源 IP/失败原因，无密钥） | `metrics.test.ts`「无凭证 401：拒绝计数落在匿名占位 × reason=401；请求日志含关联 ID 且无 Authorization」；`redact.test.ts` 全部 14 用例；镜像冒烟日志实测无 `sk-seat-` 命中 | 通过 |
| 按接入方查看拒绝指标 | `test/unit/metrics.test.ts`「401/403/429/503 分别按 caller_id 与 reason 计数」；`metrics.test.ts`（集成）403/429 用例断言真实 caller_id 归因 | 通过 |
| （MUST）日志与指标不含 APIKey/Authorization/管理员凭证/员工令牌/提示词 | `redact.test.ts`（字段名 + 内容形态 + 错误堆栈三道防线）；`test/unit/metrics.test.ts`「指标输出不含请求体内容或密钥形态字符串（安全红线）」 | 通过 |

### Requirement: 配置与启动安全

| Scenario | 追踪 | 结果 |
| :--- | :--- | :--- |
| 缺少管理员凭证 | `test/unit/config.test.ts`「treats blank ADMIN_TOKENS and OPS_TOKENS as missing」「never includes variable values in the error message」「rejects an empty environment and lists only the missing variable names」；`server.ts` 启动捕获 ConfigError 退出（镜像启动期拒绝实测同路径） | 通过 |
| 非可信代理的转发头 | `source-ip.test.ts`「ignores X-Forwarded-For when the trusted list is empty（默认配置无可信代理）」及伪造头用例组 | 通过 |
| （MUST）启动时迁移检查、不自动执行破坏性操作 | `migrations.test.ts`「reports pending migrations…」；`getMigrationStatus` 供部署侧检查（`src/db/client.ts`）；服务启动不自动迁移（`server.ts` 注释与实现一致） | 通过 |

## E6 外部验收清单（尚未执行，未标通过）

以下场景需要真实 New API 现场与管理员配合，属实施计划 Task 11 / change tasks 第 8 组：

1. 在测试 New API 配置独立渠道（接入方 APIKey + 上游地址），核对渠道连通与模型清单。
2. New API 侧验证错误码区分、Retry-After 行为与 key 切换不停服。
3. New API 日志 `upstream_request_id` 与本项目 `correlation_id` 的一致性核对（版本不捕获时改验 `X-Request-Id` 透传，本服务侧透传已验证：`verification-report.md` §4）。
4. 第二个 New API 实例以不同 caller 接入的隔离性验收。
5. 真实模型调用链路（当前推理路由准入后 501 `model_dispatch_not_implemented` 是预期结果，不是模型成功，不得记为通过）。

无现场环境时按 Task 11 Step 5 在 `e6-verification.md` 登记「阻塞」，tasks 第 8 组保持未勾选。
