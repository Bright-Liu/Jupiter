# seat-router

Jupiter 坐席池化平台的接入网关服务：为多个 New API 实例（每个实例是一个「接入方 / caller」）提供 APIKey 鉴权、模型授权、来源网段限制、RPM 与并发限流，并输出结构化日志与指标。`/v1/chat/completions` 与 `/v1/messages` 在派发栈装配后接真实模型分发（add-seat-dispatch、add-anthropic-messages-api）；派发栈未装配或 `/v1/responses`（未接线）时，请求通过完整准入链后返回 501 `model_dispatch_not_implemented`，这是预期装配态行为，不是故障。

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

## Claude Code 接入（/v1/messages）

`POST /v1/messages` 是 Anthropic Messages API 兼容面，目标是让 Claude Code 等 Anthropic 协议客户端经本网关完成真实对话。准入链、限流、并发租约、取消传播与 `/v1/chat/completions` 完全同一套，没有第二套鉴权或限流实现。

前提：派发栈已装配（`SEAT_AGENT_URL`、`SEAT_AGENT_SERVICE_TOKEN`、`POD_ID` 三要素齐备）。任一缺失时请求通过准入后返回 501 `api_error`（Anthropic 信封），这是装配态不是故障。

凭据双头兼容（两种环境变量都可用）：

- `ANTHROPIC_AUTH_TOKEN=sk-seat-…`：走 `Authorization: Bearer` 头。
- `ANTHROPIC_API_KEY=sk-seat-…`：走 `x-api-key` 头，服务端归一合成 Bearer 后进同一鉴权钩子。
- 两头并存时以 `Authorization: Bearer` 为准。

最小配置（shell）：

```sh
export ANTHROPIC_BASE_URL=http://<seat-router 地址>:3000
export ANTHROPIC_AUTH_TOKEN=sk-seat-<明文key>
claude "用一句话回答：连通性测试"
```

请求子集（一期）：`model`（必填，须在该 caller 授权 pattern 内）、`messages`（user/assistant 多轮，content 为字符串或块数组）、`system`（字符串或 text 块数组）、`max_tokens`（必填正整数，缺失返回 400）、`stream`、`temperature`、`top_p`、`stop_sequences`。历史里的 `tool_use`/`tool_result` 块降级为确定性文本占位转发（一期不发 `tool_use` 响应块，`finish_reason:tool_calls` 归一为 `end_turn`）；`image`/`document`/未知块返回 400 `unsupported_content`。`anthropic-version` 仅支持 `2023-06-01`：缺失回退该版本，其他值返回 400 并在消息里列出支持版本。`anthropic-beta` 头不触发拒绝，也不承诺任何 beta 行为。

流式响应按 Anthropic 事件序列输出 SSE：`message_start` → `ping` → `content_block_start` → `content_block_delta`×N → `content_block_stop` → `message_delta` → `message_stop`。用量按上游回传诚实映射（`input_tokens`/`output_tokens`，缺失给 0 不伪造），`thinking_tokens`/`total_tokens` 是本面扩展键。

错误排查（响应体为 Anthropic 信封 `{type:"error",error:{type,message}}`）：

| 现象 | error.type | 定位 |
| --- | --- | --- |
| 401 | `authentication_error` | key 缺失/格式错/未知/吊销/过期；核对两种凭据环境变量是否指向 `sk-seat-` key |
| 403 | `permission_error` | 模型不在 caller 授权 pattern、caller 被停用、来源 IP 不在白名单 |
| 400 | `invalid_request_error` | 缺 `max_tokens`、`messages` 空或 role 非法、`anthropic-version` 不在白名单、`image`/未知块 |
| 429 | `rate_limit_error` | RPM 或并发超限，带秒级 `Retry-After`，稍后重试 |
| 503 | `overloaded_error` | 身份池无可用身份（带 `Retry-After`）或准入存储故障 |
| 501/502/504 | `api_error` | 501=派发栈未装配；502=上游失败；504=回合超时 |

关联排查：每个响应（含错误）都带 `request-id`、`x-request-id`、`x-oneapi-request-id` 三头，同值且等于服务端日志的 `correlation_id`，凭它串联 seat-router、seat-agent 与 New API 侧日志。

真机冒烟消耗上游坐席额度，执行前须获用户明确确认。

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

## 容量管控（manual）

容量管理 API 前缀 `/admin/v1/capacity`，凭证与角色规则同「管理 API 快速上手」（admin 可写，ops 只读）。自动模式（auto）在校准结论（E4/E7）给出前全局禁用：`PATCH /config` 带 `"mode": "auto"` 一律 400。快照里的 `queue_depth`、`dispatch_wait_p95_ms` 与登入计数当前是占位读数（0 或 null，对应管道未接线），判断字段可信度看响应里的 `data_quality` 注记。

| 术语 | 一句话解释 |
| :--- | :--- |
| active_target | 目标激活身份数，人工扩缩容调整的核心数值 |
| 硬上限 | 四个不可越过的天花板：`max_total_slots`、`max_active_identities`、`max_new_logins_per_hour`、`max_identity_turnover_percent` |
| slot_capacity | 各 Pod 物理槽位数的总和，由环境变量静态声明，服务不自动感知 Pod 扩缩 |
| draining（排空中） | 身份或 Pod 的退出过渡态：不再接新会话，等在途回合与粘滞绑定自然结束 |
| 粘滞绑定 | 会话与身份的短期绑定，绑定未过期的身份不会被排空回收 |

### 查看容量快照

```sh
curl -s http://localhost:3000/admin/v1/capacity \
  -H "Authorization: Bearer $ADMIN_TOKEN"
```

预期 HTTP 200，响应体含 `snapshot`（`slot_capacity`、`actual_active`、`dispatchable_concurrency`、`slot_utilization`、`reserve` 等字段）、`config`（从未 PATCH 过时为 `null`）与 `data_quality` 三条注记。失败判断：401 `admin_unauthorized` 表示 token 不对。

### 修改容量配置

新库默认值是「试点全禁」：`mode` 为 `off`、`active_target` 为 0、四个硬上限全 0。所以首次上调 `activeTarget` 之前必须先抬 `maxActiveIdentities`，否则会被硬上限拒绝。第一步抬上限：

```sh
curl -s -X PATCH http://localhost:3000/admin/v1/capacity/config \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"reason": "首批身份上线，放宽激活上限", "maxActiveIdentities": 20}'
```

预期 HTTP 200，响应体 `config.max_active_identities` 为 20、`version` 为 1（首次 PATCH 建行，之后每次 PATCH 加 1）。第二步调目标：

```sh
curl -s -X PATCH http://localhost:3000/admin/v1/capacity/config \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"reason": "排队上升，扩大激活目标", "mode": "manual", "activeTarget": 14}'
```

预期 HTTP 200，`config.active_target` 变 14、`version` 变 2。每次 PATCH 都同事务落审计行与 `capacity_config_updated` 事件行（含前后值、actor、来源 IP、correlation_id），可用 `GET /admin/v1/capacity/events?kind=capacity_config_updated` 回看。

失败判断（前两条是 400 `invalid_capacity_params`，message 指明具体字段）：

- message 含 `max_active_identities`：目标越过激活上限。先抬上限或调低目标。
- message 含 `E4/E7`：请求把 `mode` 设成了 `auto`。校准完成前不可用，改用 `manual`。
- HTTP 422 `invalid_request_body`：缺 `reason`、字段类型不对或带了未知字段（`reason` 必填，1-512 字符；只提交 reason 不带任何配置字段也是 400）。
- HTTP 403 `admin_forbidden`：ops token 调写接口。ops 只能 GET。

### 身份排空（缩容下线单个身份）

排空是安全下线：身份标记 draining 后不再接新会话，等在途回合与粘滞绑定自然结束才收尾（PG `enabled=false`，Redis 状态置 frozen）。身份行不物理删除，审计可回看。

```sh
curl -s -X POST http://localhost:3000/admin/v1/capacity/drain \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"scope": "identity", "identityId": "agy-gem-001", "reason": "缩容下线"}'
```

预期 HTTP 202，响应体 `drain.status` 为 `"draining"`。失败判断：404 `identity_not_found` 表示身份 ID 不存在。

之后轮询任务状态（GET 会对每个未完成任务做惰性求值，条件满足时自动收尾）：

```sh
curl -s http://localhost:3000/admin/v1/capacity/drain \
  -H "Authorization: Bearer $ADMIN_TOKEN"
```

预期 HTTP 200。目标身份条目的 `status` 从 `"draining"` 变 `"completed"` 即收尾完成。绑定未过期时状态停在 `"draining"` 属预期行为，等绑定过期后再查一次即完成。

### Pod 排空（下线整个 Pod 的身份）

```sh
curl -s -X POST http://localhost:3000/admin/v1/capacity/drain \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"scope": "pod", "podId": "seat-router-pod-3", "reason": "节点回收", "timeoutMs": 600000}'
```

预期 HTTP 202，`drain.status` 为 `"draining"`，`deadline_at` 为受理时刻加 `timeoutMs`。失败判断：400 `invalid_capacity_params` 表示 podId 或 timeoutMs 非法（podId 限小写字母数字与 `.-`、1-64 字符；timeoutMs 须为正整数）。

超时后再查同一接口：仍有在途回合的身份列在该条目的 `pending` 清单里（含 `identity_id`、`inflight`、`sticky_count`），`status` 变 `"timeout"`。超时只报告不强杀，正在输出的回合不会被中断；pending 身份需人工逐一复核处置。

### 提交 Pod 扩容事件

本服务不执行 Pod 扩容，只留痕：提交事件后由 SRE 执行实际扩容并同步更新 `SLOT_CAPACITY_PODS`。

```sh
curl -s -X POST http://localhost:3000/admin/v1/capacity/pod-scale-events \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"reason": "active_target 已达 slot_capacity，申请加 Pod"}'
```

预期 HTTP 201，响应体 `event.kind` 为 `"pod_scale_requested"`，含 `event_id`、`actor`、`source_ip`、`correlation_id`。失败判断：422 表示缺 `reason`；403 表示 ops token。事后回看事件台账：

```sh
curl -s 'http://localhost:3000/admin/v1/capacity/events?kind=pod_scale_requested&limit=50' \
  -H "Authorization: Bearer $ADMIN_TOKEN"
```

预期 HTTP 200，`events` 按时间倒序，`total` 为过滤后总数。

### SLOT_CAPACITY_PODS 配置

`slot_capacity` 的数据源是环境变量 `SLOT_CAPACITY_PODS`，格式为逗号分隔的 `pod名:槽位数`：

```sh
SLOT_CAPACITY_PODS='seat-router-pod-1:4,seat-router-pod-2:4'
```

- 未设置时不报错，快照 `slot_capacity.total` 为 0。
- pod 名限小写字母数字与 `.-`（1-64 字符），槽位为正整数，每个 Pod 至多出现一次。
- 配置非法时进程启动即退出，报错含变量名与条目序号，不含变量值。
- 改槽位数值需重启进程生效；扩容后旧值一直用到重启为止。

### 回滚

- 模式回 off：`PATCH /config` 把 `mode` 改回 `"off"`（预期 200，`GET /recommendations` 的 `items` 变 `[]`）。容量视图仍可读，只是不再产建议。
- active_target 回调：`PATCH /config` 调低 `activeTarget`。下调恒放行，不受硬上限与冷却限制。
- 数据不自动回滚：`capacity_config` 与 `capacity_drains` 是配置与审计留痕，回滚镜像不清表；回退结构变更按「回滚」节的纪律写新的前向迁移。

## 坐席池调度（add-seat-pool-scheduling）

本节覆盖调度面的运维入口：策略配置、状态查看、熔断恢复、冷却语义与策略前置说明。全部管理端点要求 admin 令牌（只读端点 ops 即可），鉴权方式与「管理 API 快速上手」一致。

### 查看调度状态、事件与指标

- 全池七态与占用：`GET /admin/v1/scheduling/state`。预期返回按身份的状态、Pod 归属、并发与粘滞摘要；空池返回空列表（空态即正常，不报错）。
- 调度事件（含重绑定/冻结/熔断审计）：`GET /admin/v1/scheduling/events?limit=50&offset=0`。分页参数 `limit`/`offset`，未知参数会被 strict 拒绝（400）。
- 调度面指标（`/metrics`）：`jupiter_identity_state_count{state}`（七态计数 gauge，周期全量覆盖）、`jupiter_identity_rejections_total{identity_id,reason}`、`jupiter_identity_cooldown_total{identity_id,direction}`（enter=判入、exit=到期恢复）、`jupiter_sticky_rebinds_total{reason}`、`jupiter_breaker_transitions_total{scope,direction}`、对账/租约/粘滞续期类 `jupiter_dispatch_*`。状态 gauge 的观测间隔由 `SCHEDULING_STATE_METRICS_INTERVAL_MS` 控制（默认 60000，0=关闭循环）。

### 策略配置

- 查看：`GET /admin/v1/scheduling/policy`。无策略行时返回 null，派发按身份 ID 字典序确定性排序。
- 修改：`PATCH /admin/v1/scheduling/policy`（admin）。可改并发上限等约束字段；改动落 `scheduling_policy` 表并记审计。

### 熔断与人工恢复

- 熔断范围：`scope=pool`（整池）与 `scope=channel:channel2`（通道）。熔断期间对应范围全部候选被排除（`pool_breaked`/`channel_breaked`）。
- 人工恢复：`POST /admin/v1/scheduling/breakers/:scope/restore`（admin）。幂等：已 inactive 的 scope 重复恢复返回 false 且不写任何东西；成功恢复计 `jupiter_breaker_transitions_total{scope,direction="restore"}`。
- 身份级停用/冻结/解冻：`PATCH /admin/v1/identities/:identityId`（admin）。`enabled=false` 或 `tosFrozen=true` 置为 frozen、解除后置回 reserve（PG 持久权威，重启后由对账循环重建 Redis 视图）。注意：该 API 不开放 `cooldown_until`/`quota_exhausted` 写入（故障处置领地）。

### 冷却语义与恢复边界（重要）

- 配额类 429：一次判完。PG 写 `quota_exhausted=true` 与 `cooldown_until`（服务端 reset_time 优先，否则 now+7 天兜底），Redis 七态写 `cooldown`（不占槽位）。
- 限速类 429：10 分钟窗口内第 2 次才进入限速冷却（第 1 次只计数），退避阶梯 5 分钟→30 分钟；冷却到期后由对账循环自动迁回（`warm_idle`/`reserve`），计 `jupiter_identity_cooldown_total{direction="exit"}`。
- 配额类冷却当前没有自动恢复路径：到期预热恢复机制属 tasks 5.3（BLOCKED-ON-E3，需 `agy -p /usage` 可用性结论），管理 API 也不开放冷却字段写入。到期后身份仍被 `state_cooldown` 排除（对账规则保留既有状态键、候选过滤按状态键排除）。人工解冻需运维两步：先在 PG 清 `scheduling_identities.quota_exhausted/cooldown_until`，再删除该身份的 Redis 状态键（下轮对账自动重新播种 reserve）。只清 PG 不删键不解冻——陈旧状态键会被规则保留。操作前后用 `GET /admin/v1/scheduling/state` 确认状态变化。

### 额度策略前置说明（E3/E8 未解除）

- 轮换与常驻打分、通道一日池（daily_cap 与窗口重置）、共享储备百分位排序与均衡出票（tasks 5.1–5.6）均为 BLOCKED-ON-E3/E8：E3 = GE 实机 `agy -p /usage` 官方用量端口与周池重置行为，E8 = 通道一日池口径。实验书面结论落地前上述策略不启用、不宣称已验证。
- 台账用量聚合读面（`LedgerUsageAggregator`，调 seat-ledger `GET /ledger/v1/aggregate/identities`）已交付并可单测验证；其装配点随 5.6 消费方（均衡出票排序）落地，当前不参与任何运行路径。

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
cd "$(git rev-parse --show-toplevel)"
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

- 推理路由装配态：`POST /v1/chat/completions` 与 `POST /v1/messages` 在派发栈三要素（`SEAT_AGENT_URL`、`SEAT_AGENT_SERVICE_TOKEN`、`POD_ID`）齐备时接真实分发；任一缺失或访问 `POST /v1/responses`（add-openai-responses-api 未接线）时，通过完整准入链后返回 501 `model_dispatch_not_implemented`（messages 路径为 Anthropic 信封 `api_error`）。接入方应把 501 理解为「该协议面在当前部署态未上线」，不是可重试错误（无 Retry-After）。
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
