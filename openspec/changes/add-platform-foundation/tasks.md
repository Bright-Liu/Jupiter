## 1. 工程骨架与配置

- [x] 1.1 创建 `services/seat-router/` 的 Node.js 22、TypeScript、Fastify 与 Vitest 工程，执行安装和类型检查，预期 `npm run typecheck` 与空测试套件均成功。
- [x] 1.2 建立 `src/` 分层目录、统一错误类型、OpenAI 兼容错误响应和 request context，预期单元测试覆盖 401、403、429、503 的错误码与 `request_id`。
- [x] 1.3 实现 Zod 环境配置校验，覆盖数据库、Redis、管理员 token、可信代理网段和端口，预期缺少必需变量时启动失败且错误只含变量名。
- [x] 1.4 添加本地 `compose.yaml`，提供 PostgreSQL 与 Redis，并增加健康等待命令，预期两个容器均为 healthy。
- [x] 1.5 添加 Dockerfile、`.dockerignore`、`.env.example` 与 README 启动说明，预期按 README 能启动依赖、执行迁移并运行服务；`.env.example` 不含真实密钥。

## 2. PostgreSQL 迁移与数据访问

- [x] 2.1 创建 `seat_control` schema 和首个 node-pg-migrate 迁移，建立 `callers`、`caller_models`、`api_keys`、`admin_audit` 表及约束，预期空库迁移成功且重复执行不重复建表。
- [x] 2.2 为 caller 状态、key 哈希、key 的 caller 状态、审计时间与 caller 建立索引，预期通过迁移后的系统目录检查确认索引存在。
- [x] 2.3 实现 PostgreSQL 连接、固定 `search_path`、迁移状态检查与优雅关闭，预期集成测试证明不会访问 New API 的 `public.users`、`tokens`、`logs`、`channels` 表。
- [x] 2.4 实现 caller、模型授权、APIKey 元数据和审计 repository，预期集成测试覆盖唯一 `caller_id`、外键、限额更新与只追加审计约束。
- [x] 2.5 实现 `last_used_at` 每分钟最多更新一次的节流逻辑，预期同一 key 连续请求不会每次产生数据库 UPDATE。

## 3. 接入方与 APIKey 领域逻辑

- [x] 3.1 实现 `caller_id`、模型 pattern、CIDR、RPM 和并发参数校验，预期单元测试覆盖非法 ID、越界限额、无效 CIDR 与通配模型规则。
- [x] 3.2 实现高熵 APIKey 生成、UUID key 标识、SHA-256 哈希与恒定时间比较，预期测试确认明文只出现一次、数据库无明文且错误 key 返回统一失败。
- [x] 3.3 实现创建 caller、修改配置、启停 caller 和模型授权服务，预期集成测试覆盖重复 ID 返回 409、停用立即生效和已有在途请求不被中断。
- [x] 3.4 实现创建 key、查询 key 元数据、设置可选过期时间与吊销 key，预期测试覆盖过期、吊销、双 key 并行和旧 key 吊销后新 key 可用。
- [x] 3.5 禁止物理删除有审计记录的 caller，预期删除请求返回 409 且记录仍可查询。

## 4. 入站鉴权与准入控制

- [x] 4.1 实现 Bearer 解析和 APIKey 鉴权钩子，预期契约测试覆盖缺失、格式错误、未知、过期、吊销 key 的 401，以及停用 caller 的 403。
- [x] 4.2 实现模型授权与 `GET /v1/models` 过滤，预期测试证明精确模型和 `*` 前缀生效，未授权模型返回 403 `model_not_allowed`，且不会调用下游 handler。
- [x] 4.3 实现可信代理与来源 IP 计算，预期测试覆盖直连忽略 `X-Forwarded-For`、可信代理解析、IPv4/IPv6 CIDR 和白名单拒绝。
- [x] 4.4 实现 Redis 60 秒滑动窗口 RPM Lua 脚本与 `Retry-After`，预期两个服务实例共享计数，超限返回 429 `caller_rpm_limit_exceeded`。
- [x] 4.5 实现并发租约 Lua 脚本、60 秒心跳、15 分钟 TTL 和幂等释放，预期集成测试覆盖并发超限、正常完成、客户端断开、请求取消和实例崩溃后的 TTL 回收。
- [x] 4.6 按正确顺序串联关联 ID、鉴权、IP、模型授权、RPM 与并发准入，预期测试证明所有拒绝发生在下游 handler 和坐席选择之前。
- [x] 4.7 实现 Redis/PostgreSQL 故障时的 503 fail closed 与 `Retry-After`，预期故障注入测试证明不会跳过限额，恢复后新请求无需重启即可通过。
- [x] 4.8 实现 `/v1/models` 的授权模型列表，并为尚无真实模型 handler 的推理路径保留明确的未实现错误，预期不会返回伪造的模型成功响应。

## 5. 请求关联、审计与可观测性

- [x] 5.1 实现 `correlation_id` 生成、合法 `X-Request-Id` 采纳与非法值替换，预期所有成功和错误响应的 `X-Request-Id`、`X-Oneapi-Request-Id` 均为同一值。
- [x] 5.2 在日志和指标中加入 `caller_id`、关联 ID、路由、状态码、错误码与耗时，预期仪表盘查询能按 caller 区分 401、403、429、503。
- [x] 5.3 实现日志脱敏与测试断言，预期测试确认 Authorization、完整 APIKey、管理员 token、New API 员工令牌和提示词不会出现在日志或错误堆栈。
- [x] 5.4 实现 `/health/live`、`/health/ready` 与内网 `/metrics`，预期 PostgreSQL 或 Redis 故障时 live 为 200、ready 为 503，恢复后 ready 自动为 200。
- [x] 5.5 实现管理操作审计写入，覆盖创建或修改 caller、模型授权、创建或吊销 key、启停 caller，预期审计包含 actor、角色、前后非敏感值、来源 IP 和关联 ID，且没有密钥或哈希。

## 6. 管理 API

- [x] 6.1 实现 `ADMIN_TOKENS`、`OPS_TOKENS` 管理员认证和角色校验，预期测试证明 admin 可写、ops 只读、caller APIKey 不能访问管理 API。
- [x] 6.2 实现 `/admin/v1/callers` 查询、创建、修改和启停接口，预期契约测试覆盖字段校验、409、403 和审计写入。
- [x] 6.3 实现 `/admin/v1/callers/:callerId/keys` 创建、列表和吊销接口，预期测试确认明文只在创建响应出现，列表不含明文或哈希。
- [x] 6.4 实现 `/admin/v1/audit` 查询，预期管理员可按 caller、动作和时间过滤，ops 访问审计的权限符合设计且所有查询带分页上限。

> 2026-12-22 并行拆分决定：原 6.5–6.7（`public/` 最小管理页、一次性 key 页面行为、禁止项核查）移至独立 change `add-admin-console` 承接（mock 先行，九页）。本 change 只交付管理 API；管理 API 保持稳定，作为控制台接入方页的接线目标。

## 7. 测试、文档与发布准备

- [x] 7.1 为所有 OpenSpec 场景建立可追踪的自动化测试或联调清单，运行 `npm test` 与 `npm run test:integration`，预期 specs/caller-access 与 specs/platform-operations 的每个场景都有对应结果。
- [x] 7.2 运行 `npm run typecheck`、lint、依赖漏洞检查和 `openspec validate add-platform-foundation --strict`，预期全部通过；发现的高危依赖问题已修复或记录处置原因。
- [x] 7.3 在 README 写明本地启动、迁移、创建首个管理员与 caller、key 轮换、健康检查和回滚步骤，预期新环境可照命令执行，成功输出与失败判断明确。
- [x] 7.4 用两个服务副本执行并行 RPM、并发和 key 吊销测试，预期计数一致、旧 key 在两个副本都失效，验证设计中的多实例隔离。
- [x] 7.5 构建生产镜像并验证容器以非 root 用户运行、健康检查可用、不含开发依赖与本地 `.env`，预期镜像启动后 ready 通过。

## 8. New API 联调验收（E6 第一部分）

- [x] 8.1 在测试 New API 中用独立 caller 配置通道与模型列表，预期渠道连通，模型清单只包含该 caller 被授权的模型。
- [x] 8.2 验证错误码、`Retry-After` 与 key 轮换，预期 New API 能区分鉴权失败、模型未授权和限流，切换新 key 时不需要重启坐席服务。（巡检 2026-12-28 勾选：401/403/429+Retry-After/停用 caller/key 双活轮换已在真实 router 复现，等价证据见本目录 e6-verification.md 8.2 节）
- [x] 8.3 验证 New API 日志中的 `upstream_request_id`，预期其值等于本项目的 `correlation_id`；若现场版本不捕获该响应头，记录结果并验证 `X-Request-Id` 透传备选方案。（2026-12-29 勾选：实弹值 `req_e6eb3dc4…`（2026-12-28 请求）+ 双侧源码链（new-api 自 `X-Oneapi-Request-Id` 响应头取值落库；我方 correlationHook 双写同值）+ 我方实时采纳复现，三段证据见 e6-verification.md 8.3 节；历史请求我方日志行因滚版丢失不可逐字回对，已如实注记，备选透传方案无需启用）
- [ ] 8.4 接入第二个 New API 实例并使用不同 caller，预期两实例的 key、限额、审计和指标独立，停用其中一个不影响另一个。
