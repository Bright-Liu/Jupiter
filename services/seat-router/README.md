# seat-router

Jupiter 坐席池化平台的接入网关服务：为多个 New API 实例（每个实例是一个「接入方 / caller」）提供 APIKey 鉴权、模型授权、来源网段限制、RPM 与并发限流，并输出结构化日志与指标。模型分发（真正调用上游模型）尚未实现：请求通过完整准入链后返回 501 `model_dispatch_not_implemented`，这是当前阶段的预期行为，不是故障。

术语（首次出现，后文直接使用）：

| 术语 | 一句话解释 |
| :--- | :--- |
| caller（接入方） | 一个 New API 实例在平台的登记记录，带唯一 `caller_id`、限额与模型授权 |
| APIKey | 发给接入方的高熵密钥，形如 `sk-seat-…`，数据库只存哈希与前缀 |
| 准入链 | 每个模型请求按序通过：鉴权 → 模型授权 → RPM → 并发租约，任一步拒绝即终止 |
| 并发租约 | 准入时在 Redis 建立的占用标记，响应结束/断开/崩溃 TTL 过期时释放 |
| E6 | 实施计划里的「真实 New API 外部验收」阶段，当前未执行 |

## 前置依赖

- Node.js ≥ 22.13 且 < 23（`engines` 约束；开发机可用更高版本，生产镜像固定 22 LTS）。
- Docker 与 Docker Compose（本地依赖 PostgreSQL 16 与 Redis 7，由 `compose.yaml` 提供）。

## 本地开发启动

以下命令都在 `services/seat-router/` 目录执行。

### 1. 启动依赖容器

```sh
docker compose up -d
```

预期输出包含 `Container seat-router-postgres  Started`（或 Healthy）与 `Container seat-router-redis  Started`。约 10 秒后核对状态：

```sh
docker ps --format '{{.Names}} {{.Status}}' | grep seat-router
```

预期两行都带 `(healthy)`。若 `postgres` 一直 `health: starting`，看容器日志 `docker logs seat-router-postgres`，常见原因是 5432 端口被宿主机其他 PG 占用（`compose.yaml` 把 5432 映射到宿主机）。

### 2. 安装依赖并配置环境变量

```sh
npm install --prefer-offline
cp .env.example .env   # 然后编辑 .env 填真实值
```

`npm install` 预期无 `error` 输出；出现 `ERESOLVE` 时先确认 Node 版本。本地默认连接串是 `postgres://postgres:postgres@localhost:5432/seat_router` 与 `redis://localhost:6379/0`（compose 里的凭据仅限本地开发）。

服务进程只读环境变量，不会自动加载 `.env` 文件（未引入 dotenv）。启动前用 shell 导入：

```sh
set -a; source .env; set +a
```

失败判断：启动时若报 `missing or invalid environment variables: ADMIN_TOKENS, OPS_TOKENS`，说明管理员凭证一个都没配（两者至少配一个）；报错只列变量名，不含变量值。

### 3. 执行数据库迁移

迁移是部署/启动前的一次性步骤，服务启动时不自动执行。

```sh
npm run migrate
```

预期末尾输出（数字为迁移条数）：

```
> node-pg-migrate -m migrations up --migrations-schema seat_control --create-migrations-schema
[INFO] Processed migration: 20261222000000-init-platform-schema
[INFO] Finished `up` migrations in XXXms
```

失败判断：连接串错误时报 `ECONNREFUSED`，先确认第 1 步容器 healthy；重复执行是幂等的，已应用的迁移会显示 `No migrations to run!`，不重复建表。表结构与索引全部落在 PostgreSQL 的 `seat_control` schema（平台专用，不触碰 New API 的表）。

### 4. 构建并启动服务

```sh
npm run build
node dist/server.js
```

预期日志输出一行 JSON 启动信息并保持前台运行。失败判断：`connect ECONNREFUSED` 指向 PG 或 Redis 地址不可达；配置缺失时进程退出码 1 并打印缺失变量名。

另开终端验证：

```sh
curl -s http://localhost:3000/health/ready
```

预期 `{"status":"ok","dependencies":{"postgres":"ok","redis":"ok"}}`（HTTP 200）。

## 管理 API 快速上手

管理 API 前缀 `/admin/v1`，凭证用 `Authorization: Bearer <token>`（与接入方 APIKey 是两套体系，接入方 key 访问管理 API 一律 401）。角色两种：`admin` 可写，`ops` 只读；`ADMIN_TOKENS` 与 `OPS_TOKENS` 都是逗号分隔列表，支持轮换期双活。

### 生成管理员 token

```sh
openssl rand -hex 32
```

预期输出 64 位十六进制串。把它填入 `.env` 的 `ADMIN_TOKENS`（或 `OPS_TOKENS`），重启服务生效。下文用 `$ADMIN_TOKEN` 表示该值的 shell 变量。

### 创建首个 caller

```sh
curl -s -X POST http://localhost:3000/admin/v1/callers \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{
    "callerId": "newapi-test-01",
    "displayName": "测试 New API 实例",
    "owner": "platform-team",
    "rpmLimit": 600,
    "maxConcurrency": 20,
    "modelPatterns": ["agy-gemini-*"]
  }'
```

预期 HTTP 201，响应体含 `caller_id`、`status: "enabled"`、`created_at` 与 `model_patterns`（注意：请求体字段是 camelCase，响应是 snake_case）。失败判断：`409 caller_conflict` 表示 `caller_id` 已存在（`caller_id` 创建后不可改，物理删除不支持，只能停用）；`400 invalid_caller_input` 的 message 会指出具体字段（如 `caller_id` 不匹配 `^[a-z][a-z0-9-]{2,63}$`）；`401 admin_unauthorized` 表示 token 不对。

### 创建 APIKey

```sh
curl -s -X POST http://localhost:3000/admin/v1/callers/newapi-test-01/keys \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H 'Content-Type: application/json' -d '{}'
```

预期 HTTP 201，响应体含 `secret` 字段（`sk-seat-…` 明文）与 `key_id`、`key_prefix`。**明文只出现这一次**，之后任何接口都只返回前缀与状态；丢失即吊销重发。可选请求体 `{"expiresAt": "2026-12-31T00:00:00Z"}` 设置过期时间。

### 验证接入

```sh
curl -s -X POST http://localhost:3000/v1/chat/completions \
  -H "Authorization: Bearer sk-seat-<明文key>" \
  -H 'Content-Type: application/json' \
  -d '{"model": "agy-gemini-4-carbon"}'
```

预期 HTTP 501，响应体 `error.code` 为 `model_dispatch_not_implemented`。这证明完整准入链（鉴权、模型授权、RPM、并发租约）已通过，模型分发尚未上线（见「E6 限制」）。若响应是 401/403/429，按「错误码表」定位，请求没有进入模型分发阶段。

## key 轮换（不停服）

平台允许同一接入方同时持有两把有效 key，切换期间新旧并行：

1. 为该 caller 再创建一把新 key（上一节命令），拿到新明文。
2. 到 New API 渠道配置里把 key 换成新明文。此期间两把 key 都能通过鉴权，无需重启服务。
3. 吊销旧 key：

```sh
curl -s -X POST http://localhost:3000/admin/v1/callers/newapi-test-01/keys/<旧key_id>/revoke \
  -H "Authorization: Bearer $ADMIN_TOKEN"
```

预期 HTTP 200，响应体 `status: "revoked"`。吊销即时生效：旧 key 的下一个请求就是 401（多副本下同样即时，事实源在共享 Redis/PG，不做进程内缓存）。失败判断：`404 key_not_found` 表示 key_id 不属于该 caller 或已吊销。

## 健康检查与指标

| 端点 | 语义 | 预期 |
| :--- | :--- | :--- |
| `GET /health/live` | 进程能响应即 200，不查任何依赖 | 200 `{"status":"ok"}` |
| `GET /health/ready` | 并行探测 PostgreSQL（`SELECT 1`）与 Redis（`PING`），各 1 秒超时 | 双依赖正常 200；任一不可用 503，响应体对应项为 `"unavailable"` |

就绪语义：ready 503 时编排平台应把该实例摘出流量，依赖恢复后同一进程 ready 自动回到 200，不需要重启。ready 响应体只有状态枚举，不含连接串、错误消息或堆栈；探针失败细节只进服务端 warn 日志。

`GET /metrics` 输出 Prometheus 文本，**不要求接入方 APIKey**。暴露面只允许内网管理网络访问，必须由部署侧网络策略（安全组 / NetworkPolicy）限制来源，本服务自身不做鉴权。当前注册三个指标：

- `jupiter_request_rejections_total{caller_id,reason}`：被拒请求计数，reason 为 401/403/429/503；
- `jupiter_model_requests_total{caller_id,model,channel,status}`：通过准入的模型请求计数，model 是命中的授权 pattern（防止标签基数爆炸），channel 当前恒为 `unrouted`；
- `jupiter_caller_concurrent_rounds{caller_id}`：接入方在途回合数（进程本地视角，多副本求和用 `sum()`）。

每个请求另有一行结构化请求日志（pino 单行 JSON），字段含 `route`、`status_code`、`duration_ms`、`caller_id`、`correlation_id`、`source_ip`、`error_code`。日志管道全程脱敏：Authorization 头、`sk-seat-…` 密文、管理员 token、提示词字段不会出现在任何日志里。

## 错误码表

数据面（模型接口，OpenAI 兼容 `error` 对象，含 `code`、`message`、`request_id`）：

| code | HTTP | Retry-After | 含义 |
| :--- | :--- | :--- | :--- |
| `caller_api_key_required` | 401 | 无 | 未携带 Authorization 头 |
| `caller_api_key_invalid` | 401 | 无 | key 未知、已吊销或已过期（三态统一，防密钥枚举） |
| `caller_disabled` | 403 | 无 | 接入方已停用 |
| `model_not_allowed` | 403 | 无 | 模型不在该接入方授权清单 |
| `source_ip_not_allowed` | 403 | 无 | 来源 IP 不在接入方白名单网段 |
| `caller_rpm_limit_exceeded` | 429 | 有（秒） | 超过每分钟请求数上限 |
| `caller_concurrency_limit_exceeded` | 429 | 有（秒） | 超过并发回合上限 |
| `admission_store_unavailable` | 503 | 有（秒） | PG/Redis 不可用，fail closed（宁拒不漏） |
| `model_dispatch_not_implemented` | 501 | 无 | 准入通过，模型分发未实现（当前阶段预期值） |
| `internal_error` | 500 | 无 | 未预期错误，响应不含内部细节 |

管理面（`/admin/v1`）：`admin_unauthorized` 401、`admin_forbidden` 403（ops 访问写接口）、`invalid_caller_input` / `invalid_key_input` 400、`caller_conflict` 409、`caller_not_found` / `key_not_found` 404、`caller_delete_not_allowed` 409（物理删除被拒绝，请用停用：`PATCH` 把 `status` 改为 `"disabled"`）、`invalid_request_body` 422。所有错误响应都带 `X-Request-Id` 与 `X-Oneapi-Request-Id` 两个关联 ID 头，排障时引用该值查日志。

## 生产镜像

### 构建

构建上下文必须是仓库根，不能是 `services/seat-router/`：

```sh
cd /Users/kaixin/00.github-private/Jupiter
docker build -f services/seat-router/Dockerfile -t seat-router:test .
```

原因：`@jupiter/contracts` 与 `@jupiter/admission` 都是 `file:../../shared/<包名>` 依赖，上下文必须携带 `shared/contracts` 与 `shared/admission`。首次构建需拉取 `node:22-slim` 基础镜像，较慢属正常；失败时先看报错是否指向 `shared/contracts` 或 `shared/admission` 不存在，或 `npm ci` 解析失败（即上下文给错了）。预期末尾输出 `naming to docker.io/library/seat-router:test`。

镜像约束（可用以下命令核对）：

```sh
docker run --rm --entrypoint sh seat-router:test -c '
  id -u;
  node -v;
  test -e node_modules/@jupiter/admission/dist/index.js && echo "admission dist OK";
  test ! -e .env && echo "no .env";
  test ! -e node_modules/vitest/package.json && echo "no vitest"'
```

预期依次为：`1000`（非 root 的 node 用户）、`v22.x`、`admission dist OK`（准入脚本已内联于 @jupiter/admission，随包的 dist 交付，镜像内不再有独立 .lua 文件）、`no .env`、`no vitest`（按 `node_modules/vitest/package.json` 不存在判定，无开发依赖）。构建上下文错误的典型症状是构建第一阶段就报 `COPY failed` 或 `npm ci` 找不到 `@jupiter/contracts`。

### 数据库迁移

镜像携带 `migrations/`，用一次性容器执行（连库参数走环境变量）：

```sh
docker run --rm --env DATABASE_URL='postgres://USER:PASSWORD@HOST:5432/DBNAME' \
  seat-router:test npm run migrate
```

预期输出同本地第 3 步。重复执行幂等。

### 运行

```sh
docker run -d --name seat-router \
  -p 3000:3000 \
  --env DATABASE_URL='postgres://USER:PASSWORD@host.docker.internal:5432/DBNAME' \
  --env REDIS_URL='redis://host.docker.internal:6379/0' \
  --env ADMIN_TOKENS='<随机64位hex>' \
  --env OPS_TOKENS='' \
  --add-host=host.docker.internal:host-gateway \
  seat-router:test
```

容器内访问宿主机上的 compose 依赖用 `host.docker.internal`（Docker Desktop 自带；Linux 加 `--add-host` 参数）。验证：

```sh
curl -s http://localhost:3000/health/ready
docker ps --format '{{.Names}} {{.Status}}' | grep seat-router
```

预期第一条返回 `{"status":"ok",...}`；第二条状态含 `(healthy)`（镜像内置 HEALTHCHECK 每 10 秒打 `/health/ready`，依赖故障时容器转 `unhealthy`）。`docker logs seat-router` 应输出单行 JSON 日志；发一个 401 请求后日志里应出现含 `correlation_id`、`source_ip`、`error_code` 的请求行，且全文 `grep sk-seat-` 无命中。

## 回滚

- 应用回滚：把流量切回上一个镜像 tag（`docker stop` + 用旧 tag 重新 `docker run`，或编排平台回退）。服务无状态，回滚只需保证 PG 与 Redis 地址不变。
- 数据库不自动回滚：迁移只提供 up，没有 down 脚本（保留审计与元数据是规格要求）。回滚到旧版本镜像时，旧代码遇到新表结构按兼容设计处理；如需回退结构变更，人工评估后写新的前向迁移，禁止手删表。
- 吊销/停用是即时生效的运营操作，不需要回滚配合；误停用用 `PATCH status: "enabled"` 恢复。

## E6 限制（外部验收未执行）

- 模型分发未实现：三条推理路由 `POST /v1/chat/completions`、`POST /v1/responses`、`POST /v1/messages` 通过完整准入链后一律返回 501 `model_dispatch_not_implemented`。接入方应把 501 理解为「平台模型面未上线」，不是可重试错误（无 Retry-After）。
- 真实 New API 联调（渠道配置、`upstream_request_id` 核对、双实例接入）属于实施计划 Task 11 / change tasks 第 8 组，尚未执行；任何已完成的本地验证都不能替代该验收。

## 测试

```sh
docker compose up -d
npm test                                  # 单元测试，预期 9 个文件全 passed
DATABASE_URL='postgres://postgres:postgres@localhost:5432/seat_router' \
REDIS_URL='redis://localhost:6379/0' \
  npm run test:integration                # 集成测试，预期 12 个文件全 passed（169 用例）
npm run typecheck                         # 预期无输出（零错误）
npm audit --omit=dev --registry=https://registry.npmjs.org   # 预期 found 0 vulnerabilities
```

集成测试不设 `DATABASE_URL`/`REDIS_URL` 会快速失败并出现大量 skipped（假绿的镜像形态），跑之前先确认两个变量已设。本机 npm 源若是 npmmirror，其 audit 接口未实现会报 404，audit 命令需按上面显式指定官方 registry。
