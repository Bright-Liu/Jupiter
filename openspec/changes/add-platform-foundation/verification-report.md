# add-platform-foundation 多副本最终演练报告（实施计划 Task 10 Step 5）

- 日期：2026-12-22
- 执行席：SDD 两席制实施席（Task 10）
- 镜像：`seat-router:test`（本 change 构建，非 root、Node v22.24.0、含三个准入 lua 脚本）
- 拓扑：实例 A（镜像，宿主端口 3100）、实例 B（镜像，宿主端口 3102）、实例 C（演练 harness：导入 `services/seat-router/dist` 编译产物组装，推理 handler 改为永久悬挂，宿主端口 3103）。三者共享同一 PostgreSQL 16 与 Redis 7（`services/seat-router/compose.yaml` 容器）。
- C 实例说明：生产镜像的推理路由是 501 即时返回，无法长时间持有并发租约；按 brief「可用镜像跑或 tsx 直起」的口径，用 dist 产物加悬挂 handler 造一个可持有租约的副本，仅作演练工具，不入库、不改任何 src/ 代码。
- 总结论：五项中四项通过；**PG 故障 fail closed 一项发现 Critical 缺陷**——已建立的 PG 连接被服务端终止（如 `docker stop`、PG 维护重启、故障转移）时进程整体崩溃退出（详见第 6 节），规格「依赖恢复后就绪检查自动恢复、无需重启服务」在该故障形态下不成立。该缺陷未修（任务纪律：不动业务代码，原样上报），需 fix round 处理。

## 1. RPM 竞争（限额跨实例生效）— 通过

| 项 | 内容 |
| :--- | :--- |
| 准备 | caller `drill-rpm-01`（rpmLimit=3），key 一把 |
| 命令 | 实例 A 连发 3 次 `POST /v1/chat/completions`，随后实例 B 第 4 发，再 A 第 5 发 |
| 预期 | A 三发通过（501 计入窗口）；B 第 4 发 429 `caller_rpm_limit_exceeded` 带 `Retry-After`；A 同窗口同样 429 |
| 实际 | `A#1..3 -> 501`；B：`HTTP/1.1 429 Too Many Requests`、`retry-after: 60`、响应体 `code: caller_rpm_limit_exceeded`；`A#5 -> 429` |
| 结论 | 通过。计数存于共享 Redis（`seat:rpm:{caller_id}` 滑动窗口），任一副本消费对全体副本生效，两个方向都验证到 |

## 2. 并发释放（A 实例释放后 B 实例可进入）— 通过

| 项 | 内容 |
| :--- | :--- |
| 准备 | caller `drill-conc-01`（maxConcurrency=1）；C 实例（悬挂 handler）持有租约 |
| 命令 | C 发起悬挂请求 → B 同 key 第二发 → 客户端断开 C 的请求（curl `--max-time` 到期 abort）→ B 再发 |
| 预期 | B 第二发 429 `caller_concurrency_limit_exceeded`；C 断开后租约释放；B 再发通过准入得 501 |
| 实际 | B 第二发：`HTTP/1.1 429`、`retry-after: 899`（指向租约 TTL 到期时刻，符合「Retry-After = 最早过期租约释放时刻」设计）；C 断开约 1.5 秒后 `B-after-release -> 501` |
| 结论 | 通过。租约事实源在共享 Redis hash（`seat:conc:{caller_id}`），上限与释放都跨副本即时生效；客户端断开触发的幂等释放在真实 abort 路径上有效 |

## 3. key 吊销跨实例即时生效 — 通过

| 项 | 内容 |
| :--- | :--- |
| 准备 | caller `drill-revoke-01`，key 一把（key_id `b620a410-…`） |
| 命令 | A 用 key 请求（吊销前）→ 在 B 的管理 API `POST /admin/v1/callers/drill-revoke-01/keys/<key_id>/revoke` → A 立刻再请求 → B 再请求 → 另发一把新 key 在 A 请求 |
| 预期 | 吊销前 501；吊销响应 200 且 `status: revoked`；吊销后 A、B 均 401；新 key 不受影响（501） |
| 实际 | `A-before-revoke -> 501`；吊销 `revoke_http=200`、`"status":"revoked"`、`"revoked_at":"2026-12-22T16:35:51.588Z"`；`A-after-revoke -> 401`、`B-after-revoke -> 401`（吊销后毫秒级）；`A-new-key -> 501` |
| 结论 | 通过。鉴权事实源在 PostgreSQL 且每请求现读、无进程内缓存，吊销对所有副本即时生效；双 key 隔离同时得到验证 |

## 4. 关联 ID 透传（X-Request-Id 进出一致）— 通过

| 项 | 内容 |
| :--- | :--- |
| 命令 | ① B 实例带 `X-Request-Id: drill-fixed-req-id-2026` 请求；② A 实例不带该头请求；③ A 实例带非法值 `X-Request-Id: short`（<8 字符）请求 |
| 预期 | ① 响应头 `X-Request-Id` 与 `X-Oneapi-Request-Id` 都回显传入值；② 服务端生成 `req_<uuid>` 且两个响应头与响应体 `error.request_id` 一致；③ 非法值被替换为生成 ID |
| 实际 | ① 两响应头均为 `drill-fixed-req-id-2026`；② 两响应头与 body.request_id 均为 `req_f8e0977c-6d62-4fa9-b46a-cefe33344818`；③ 响应头为生成的 `req_ccac40ad-…`，未回显非法值 |
| 结论 | 通过。多实例下关联 ID 行为一致，满足「错误响应也带关联 ID」（演练各步 429/401/503 响应体均含 request_id，与请求日志 correlation_id 可互查） |

## 5. PG 故障 fail closed — **未通过（Critical 缺陷 C1）**

| 项 | 内容 |
| :--- | :--- |
| 命令 | `docker stop seat-router-postgres` → 观察 A/B 实例 → `docker start seat-router-postgres` → 重启容器 |
| 预期（spec「PostgreSQL 不可用」+「健康检查与就绪状态」） | 进程存活：`/health/live` 200、`/health/ready` 503（postgres=unavailable）；模型请求 503 `admission_store_unavailable` 带 `Retry-After`；PG 恢复后同一进程 ready 自动回 200，无需重启 |
| 实际 | **两个实例（A、B）在 PG 连接被终止后数秒内进程崩溃退出（exit code 1）**，全部端口不可达（curl `http_code=000`），既没有 503 响应也没有 live 200 |
| 结论 | **未通过**。fail closed 的「不默默放行」方向未被打穿（进程死了不可能放行），但规格承诺的 503 响应语义与「无需重启」的自愈均不成立。详见第 6 节根因 |

补强证据（fail closed 其余路径均正常）：

- **Redis 故障路径（对照，进程存活）**：`docker stop seat-router-redis` 后实例 B 存活，`/health/ready` → 503 `{"status":"unavailable","dependencies":{"postgres":"ok","redis":"unavailable"}}`，模型请求 → 503 `admission_store_unavailable` + `retry-after: 5`；`docker start seat-router-redis` 后同一进程 ready 自动回 200、请求恢复 501，容器无重启。Redis 断连→自愈链路完整符合规格。
- **启动期 fail closed（PG 不可达）**：PG 地址不可达时新起实例，进程拒绝启动：exit code 1，日志 `seat-router 启动失败 Error: connect ECONNREFUSED …:5499`。
- **编排器拉起恢复**：PG 恢复 + 容器重启后 ready 200、有效 key 请求恢复 501。崩溃场景下恢复依赖容器重启（HEALTHCHECK 会转 unhealthy，配合编排器 restart 策略可自动拉起），但这是缺陷兜底而非规格行为。

## 6. 缺陷 C1：已建立的 PG 连接被终止时进程崩溃（Critical，未修）

- **现象**：`docker stop seat-router-postgres`（向 PG 发 SIGTERM，PG 以 FATAL 57P01 `terminating connection due to administrator command` 断开所有客户端连接）后约 1 秒，所有 seat-router 实例进程崩溃退出。
- **根因（崩溃堆栈实证）**：`node:events` 抛 `throw er; // Unhandled 'error' event`，`Emitted 'error' event on BoundPool instance`，来源 `pg-pool/index.js idleListener`。`src/db/client.ts` 的 `createDb` 创建 Pool 后没有挂 `pool.on('error', …)` 监听；pg 约定空闲客户端的连接错误会以 'error' 事件形式冒泡到 Pool，无监听者即进程崩溃。
- **为什么集成测试没拦住**：现有 PG 故障用例注入的是查询级失败（让 `pool.query` 抛错，走 503 转换路径）；「已建立的空闲连接被服务端杀掉」这条 TCP 级路径没有用例。Redis 侧同类问题在 Task 6 已用 no-op 监听防住（`createAdmissionRedis` 必挂 error 监听），PG 侧漏配。
- **规格影响**：`specs/platform-operations`「健康检查与就绪状态」场景「依赖恢复」（不需要重启服务）不成立；`specs/caller-access`「PostgreSQL 不可用」场景的 503 响应语义（错误体 + Retry-After）在该故障形态下无法送达。真实生产中 PG 维护重启、故障转移、网络闪断都会触发此路径。
- **修复方向（供 fix round 参考，本席未改代码）**：`createDb` 给 Pool 挂 `pool.on('error', (err) => logger.warn(...))`（与 Redis 的 no-op/结构化日志监听同构），并补一条真实杀连的回归测试（如集成测试里 `SELECT pg_terminate_backend(...)` 杀掉空闲连接后断言进程存活、ready 503、恢复后 200）。
- **演练期间该缺陷共复现两次**（第二次为取启动期证据再次停 PG），行为一致，确定性缺陷而非偶发。

## 7. 演练环境清理

- 三个演练 caller（drill-rpm-01、drill-revoke-01、drill-conc-01）已通过管理 API `PATCH status="disabled"` 停用（响应 200），停用后旧 key 立即 403 `caller_disabled`（顺带验证了停用路径）。
- 实例 A/B 容器已删除；C harness 进程已停止；`compose.yaml` 的 PG/Redis 容器恢复运行且 healthy。
- 演练中创建的 key 均随 caller 停用失效；本报告只记录 key 前缀与 key_id，不含明文。
