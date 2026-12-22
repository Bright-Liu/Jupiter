## Context

当前 Jupiter 只有 POC 01 与 POC 03，没有生产服务、数据库 migration 或统一鉴权。架构设计已经确定 New API 与坐席平台的分工：New API 管理员工、令牌、额度、价格和账单；坐席平台只管理 New API 接入方、坐席身份与上游容量。

本 change 是后续坐席调度、台账与容量控制的前置。此时还没有真实模型转发与坐席选择实现，因此准入逻辑必须做成可复用组件，并用测试中的下游 handler 验证，不能提前实现一个假的坐席调度器。

外部约束：

- 一个或多个 New API 实例共用同一坐席平台。
- 接入方 APIKey 走标准 Bearer 认证，能填入 New API 自定义渠道。
- PostgreSQL 与 Redis 已在架构中选定。
- 管理台一期只服务平台管理员与运维，不复制 New API 员工页面。

## Goals / Non-Goals

**Goals:**

- 建立 `services/seat-router/` 生产服务骨架与测试体系。
- 提供接入方、APIKey、模型授权、来源限制、RPM 与并发准入。
- 保证多副本下限流和并发租约一致，故障时 fail closed。
- 提供管理 API、审计、健康检查与结构化日志。管理界面由独立 change `add-admin-console` 交付（2026-12-22 并行拆分决定）。
- 建立逻辑请求关联 ID，支持 New API 的 `upstream_request_id` 关联。

**Non-Goals:**

- 不实现 OpenAI 模型转发、坐席选择、ACP 或 `streamAssist` 适配。
- 不实现员工、员工令牌、员工额度、价格、账单、部门分摊与月结。
- 不实现管理员 SSO、组织同步与细粒度资源权限。
- 不实现 New API 的部署、数据库或渠道管理。
- 不做鉴权结果的长 TTL 缓存。

## Decisions

### 1. 服务与代码结构

采用 Node.js 22 LTS、TypeScript、Fastify、Zod、`pg`、`ioredis`、`node-pg-migrate` 与 Vitest。开发机可以使用更高版本 Node，但 `package.json` 的 engines 与生产镜像以 Node 22 LTS 为准。

理由：POC 03 的 ACP 类型和模块是 TypeScript，后续 seat-router 与 agy-shell 复用同一语言可减少协议转换。Fastify 的 `onRequest`、`preHandler`、`onResponse` 与请求生命周期钩子适合统一准入和释放租约。

目录按职责拆分：

```text
services/seat-router/
├── src/
│   ├── server.ts
│   ├── config.ts
│   ├── db/                 # 连接、迁移与 repository
│   ├── callers/            # 接入方、模型授权与 key 管理
│   ├── auth/               # 接入方与管理员认证
│   ├── admission/          # IP、RPM、并发租约与错误响应
│   ├── correlation/        # correlation_id 与响应头
│   ├── audit/
│   ├── health/
│   ├── admin/              # 管理 API
│   └── observability/
├── migrations/
├── test/
│   ├── unit/
│   └── integration/
├── package.json
└── Dockerfile
```

`assistant-adapter` 后续可以复用 `auth`、`admission`、`correlation` 与 `audit` 包。一期先放在同一服务内，等第二个服务实际接入时再抽成 workspace package，避免过早抽象。

备选是 Go。它适合高并发代理，但会增加一套与 ACP 模块不同的语言。若评审改选 Go，proposal 与 specs 的外部行为不变，tasks 中的工程脚手架和测试命令需要重写。

### 2. 数据模型与 schema 隔离

使用独立 PostgreSQL schema `seat_control`。连接账号的 `search_path` 固定为该 schema，不使用 New API 的 `public` 表。

| 表 | 关键字段 | 约束与用途 |
|:---|:---|:---|
| `callers` | `caller_id text pk`、`display_name`、`owner`、`status`、`rpm_limit`、`max_concurrency`、`allowed_cidrs text[]`、`created_at`、`updated_at` | `caller_id` 匹配 `^[a-z][a-z0-9-]{2,63}$`。状态为 `enabled` 或 `disabled`。限额为正整数 |
| `caller_models` | `caller_id`、`pattern`、`created_at` | 联合主键。pattern 为精确模型名或以 `*` 结尾的前缀；外键级联删除授权，不删除 caller |
| `api_keys` | `key_id uuid pk`、`caller_id`、`key_prefix`、`key_hash char(64)`、`status`、`expires_at`、`last_used_at`、`created_at`、`revoked_at` | `key_hash` 唯一，`key_prefix` 用于页面展示。状态为 `active` 或 `revoked`。按 `caller_id + status` 建索引 |
| `admin_audit` | `audit_id bigserial pk`、`actor`、`actor_role`、`action`、`caller_id`、`key_id`、`correlation_id`、`source_ip`、`before_data jsonb`、`after_data jsonb`、`created_at` | 只追加。`before_data` 与 `after_data` 由白名单字段生成，禁止写入密钥、哈希与 Authorization |

`api_keys.last_used_at` 的更新按 key 每分钟最多一次，避免每个请求都写 PostgreSQL。

一期不物理删除 caller。管理 API 的 DELETE 或永久删除操作返回 409，只允许 PATCH 状态为 `disabled`。

### 3. APIKey 格式与认证

密钥格式：

```text
sk-seat-<key_id 去掉连字符>.<43 个 URL-safe 随机字符>
```

- `key_id` 是 UUID，用于定位记录，不是秘密。
- 随机部分使用 `crypto.randomBytes(32)` 与 base64url 编码。
- 数据库保存 SHA-256 十六进制哈希。随机密钥熵足够，不需要 bcrypt/argon2 的慢哈希。
- 查询到 key 后使用 `timingSafeEqual` 比较请求哈希与数据库哈希。
- 认证不做长 TTL 缓存。每次请求读取 key、caller 与模型授权，保证停用和吊销立即生效。以一期预期的请求量，PostgreSQL 点查成本可接受；后续若成为瓶颈，再引入带主动失效的短缓存。

密钥创建与轮换只在响应中返回一次明文。管理 API 与审计均不返回哈希。

### 4. 请求处理顺序

所有模型相关请求按以下顺序处理：

1. 生成或校验 `correlation_id`，写入请求上下文与响应头。
2. 解析 Bearer APIKey，查询 key 与 caller。
3. 检查 key 状态、过期时间和 caller 状态。
4. 计算真实来源 IP，检查 caller 的 CIDR 白名单。
5. 对推理请求解析模型名并检查授权。`GET /v1/models` 只返回授权列表，不占用并发。
6. 对 `/v1/*` 模型 API 执行 RPM 限制。
7. 对推理请求建立并发租约。
8. 调用后续注册的模型 handler。当前 change 的测试使用假下游验证生命周期，生产 handler 由后续 change 提供。

错误统一为：

```json
{
  "error": {
    "message": "可读说明",
    "type": "caller_access_error",
    "code": "caller_rpm_limit_exceeded",
    "request_id": "req_..."
  }
}
```

状态码遵循 specs：无效 key 为 401，caller 停用、模型未授权或 IP 不允许为 403，RPM 与并发超限为 429，准入依赖故障为 503。429 与 503 都带秒级 `Retry-After`。

### 5. 来源 IP 与可信代理

配置项 `TRUSTED_PROXY_CIDRS` 默认为空。

- 对端地址不在可信代理网段时，只使用 socket remote address，忽略 `X-Forwarded-For`。
- 对端在可信代理网段时，从转发链最右侧向左取第一个不在可信代理网段的地址。
- CIDR 使用 `ipaddr.js` 解析，同时支持 IPv4 与 IPv6。
- 来源 IP 同时写入审计与访问日志，但不写员工信息。

### 6. Redis 滑动窗口与并发租约

使用 Redis Cluster 兼容的 Lua 脚本，避免依赖事务命令的跨 slot 行为。每个 caller 使用独立 key，并在部署时为 Redis key 加统一前缀。

RPM 使用 60 秒滑动窗口：

- ZSET member 为请求唯一 ID，score 为毫秒时间。
- 先删除 60 秒前成员，再判断 `ZCARD`。
- 未超限则写入当前 member 并设置 key TTL。
- 超限则返回最早成员距离窗口释放的秒数作为 `Retry-After`。

并发使用 hash 租约：

- field 为 `lease_id`，value 为过期时间。
- 准入脚本清理过期 field，再比较当前数量与 `max_concurrency`。
- 通过后写入租约，初始 TTL 15 分钟。
- 请求期间每 60 秒续期。
- 响应结束、客户端断开、请求错误或取消时执行幂等 `HDEL`。
- 进程崩溃时租约最迟在 15 分钟后被下一次准入脚本清理。

RPM 与并发是两次独立操作。并发被拒绝时，本次请求已经计入 RPM；这表示尝试次数，不影响安全语义。

Redis 超时设为 200 毫秒，最多一次快速重试。任何 Redis 错误都对新请求返回 503，不做本地降级计数。PostgreSQL 查询失败同样返回 503。

### 7. 关联 ID 与 New API 对接

- 未提供 `X-Request-Id` 时生成 `req_<UUID>`。
- 提供的 `X-Request-Id` 只有匹配 `^[A-Za-z0-9._:-]{8,128}$` 时才采用，否则重新生成。
- 响应同时写 `X-Request-Id` 与 `X-Oneapi-Request-Id`，值均为 `correlation_id`。
- 后续坐席调度为每次内部尝试生成 `attempt_id`，并保存 `correlation_id`、`caller_id` 与尝试序号。

New API 会把上游响应的 `X-Oneapi-Request-Id` 捕获到 `logs.upstream_request_id`。E6 联调时必须验证现场版本确实有该行为；若没有，改用渠道透传调用方 `X-Request-Id` 的备选方案。

### 8. 管理 API 与管理员认证

管理 API 统一前缀 `/admin/v1`：

| 方法与路径 | 角色 | 用途 |
|:---|:---|:---|
| `GET /callers`、`GET /callers/:callerId` | admin、ops | 查询接入方与限额 |
| `POST /callers` | admin | 创建接入方与初始授权 |
| `PATCH /callers/:callerId` | admin | 修改名称、负责人、限额、CIDR、状态 |
| `GET /callers/:callerId/keys` | admin、ops | 查看 key 元数据 |
| `POST /callers/:callerId/keys` | admin | 创建 key，返回一次明文 |
| `POST /callers/:callerId/keys/:keyId/revoke` | admin | 吊销 key |
| `GET /audit` | admin | 按 caller、动作与时间查询审计 |

管理员凭证通过 `ADMIN_TOKENS` 与 `OPS_TOKENS` 配置，值为逗号分隔的高熵 token。使用恒定时间比较，支持轮换时配置多个 token。该方案是内部系统的最小实现；SSO 与细粒度权限留给后续独立 change。

### 9. 管理界面归属

2026-12-22 并行拆分决定：管理界面不再随本 change 以 `public/` 无构建页面交付，由独立 change `add-admin-console` 承接（Vite + React + TypeScript，mock 先行，九页）。本 change 只交付管理 API 并保持其稳定。原「最小管理页面」一节的安全约束（token 仅存内存、一次性 key 展示、ops 隐藏写操作、不出现员工治理功能）转入 `add-admin-console` 的 spec。

### 10. 健康检查、日志与指标

- `/health/live` 不检查依赖，只返回进程存活。
- `/health/ready` 执行 PostgreSQL `SELECT 1` 与 Redis `PING`，两者都成功才返回 200。
- 日志使用 pino，配置 Authorization、cookie、admin token 与可能的 key 字段脱敏。
- 指标至少包含请求总数、拒绝总数、延迟、当前 RPM 窗口计数、当前并发租约数与 Redis/PG 错误数，按 `caller_id`、路由、状态码和错误码打标签。
- `/metrics` 只监听内网管理端口或由 NetworkPolicy 限制访问。

### 11. 配置与启动安全

必需配置：

```text
NODE_ENV、PORT、DATABASE_URL、REDIS_URL
ADMIN_TOKENS 或 OPS_TOKENS 至少一组
TRUSTED_PROXY_CIDRS（可选）
```

启动时使用 Zod 校验配置。错误消息只包含变量名，不打印连接串或 token。迁移命令独立于服务启动命令，部署流水线先执行迁移，再滚动发布服务。

## Risks / Trade-offs

- [Redis 故障会阻断所有新模型请求] → 这是 fail closed 的明确选择。通过就绪检查、Redis 告警、连接超时和快速重试降低影响；已有流式请求不强制中断。
- [每次鉴权查 PostgreSQL 增加延迟] → 一期不做缓存以换取吊销立即生效。SQL 只走 key 唯一索引与 caller 主键，记录 p95；成为瓶颈后再设计带失效通知的缓存。
- [滑动窗口在窗口边界可能有突发] → 60 秒窗口比固定分钟桶更平滑，但不提供全局限速的严格匀速。若 E4 证明不足，再改令牌桶，外部错误协议不变。
- [管理员静态 token 没有 SSO 与细粒度权限] → 仅在内网开放，要求高熵、可轮换、审计与网络限制；组织 SSO 后续单独建设。
- [New API 版本可能不捕获上游 request ID] → E6 先验证；失败时启用 `X-Request-Id` 透传备选，不阻塞接入控制本身。
- [并发租约续期失败可能提前释放] → 续期失败时记录错误并让请求尽快终止，避免无主租约被其他请求复用；TTL 与心跳间隔在集成测试中验证。
- [管理页移出后浏览器级验证后移] → 接入方管理界面由 `add-admin-console` 交付（mock 先行）；管理 API 行为由本 change 契约测试覆盖，浏览器主流程验证（创建 caller、生成 key、停用、轮换）在该 change 的接线任务完成。

## Migration Plan

1. 为平台创建独立数据库或 schema，执行全部 migration。
2. 配置管理员 token、PostgreSQL、Redis 与可信代理网段。
3. 部署两个服务副本，确认 `/health/ready` 通过。
4. 创建第一个 `caller_id`、模型授权、RPM/并发限额与 APIKey。
5. 在测试 New API 中配置渠道，验证 401、403、429、key 轮换与 `upstream_request_id`。
6. 逐步接入其他 New API 实例。每个实例使用独立 caller，不共享 key。

回滚：

- 优先在 New API 停用对应渠道，或在坐席平台停用 caller。
- 服务镜像可回退到上一版本。
- 不执行数据库 down migration，不删除 caller、key 元数据与审计。新增表保留，避免回滚丢审计。

## Open Questions

- 首批接入方的准确 `caller_id`、模型清单、RPM 与并发值，由 E6 联调前和各 New API 负责人确认。它们是部署配置，不改变本 change 的表结构、协议与任务拆分。
- 生产域名、Ingress、TLS 与 NetworkPolicy 由 SRE 在部署阶段确定。
- 管理员 SSO、组织同步和更细的资源权限放到完整管理控制台阶段。
- 真实 New API 联调的可用环境与管理员时间是外部依赖。若执行阶段不具备条件，第 8 组任务保持未完成并列入验证报告，不用 mock 结果冒充现场验收。
