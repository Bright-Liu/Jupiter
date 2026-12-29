# 开发排障记录

开发与真机验证中遇到的问题都记在这里。每条按「现象、根因、判据、处置」展开。判据写的是当时实际用过的命令与输出形态，照抄即可复现。

维护约定：新问题追加进对应小节。收口的标日期与提交号。未收口的写明当前状态。

## 链路与术语

请求链路：

```
dsh → New API → assistant-adapter → 海外 Squid → GE streamAssist
```

- dsh：用户本机的 agent 客户端，Web UI 在 127.0.0.1:3080。
- New API：九江集群里的 OpenAI 兼容网关，moldex-maas-new 命名空间。渠道「璇助理」指向 adapter。relay 上游超时来自 MB `system_configs.request_timeout`（当前 3000 秒），不是链路故障的凶手。
- adapter：assistant-adapter 服务，jupiter 命名空间。把 OpenAI chat 协议转成 GE streamAssist 调用。
- GE：Google 引擎。streamAssist 是其 Discovery Engine 助手接口，以 SSE 返回。SSE 是服务器逐行推送事件的长连接格式。
- 台账：seat-ledger 服务落 Postgres `seat_ledger.attempts` 表的调用流水。
- mint：用 refresh_token 换取新 access_token 的动作。
- console：Jupiter 运维控制台（web/console）。

## 案例 1：调用量没进台账（2026-12-29 修复，44c7dea）

### 现象

dsh 调 ge-streamassist 成功且有回复。console 台账页没有新记录。`seat_ledger.attempts` 表 0 行，该表自上线从未写入成功。

### 根因

三层漏洞叠加：

1. executor 用 `performance.now()` 差值算耗时，得到浮点数，例如 6929.672101999633。
2. contracts 的 zod 校验只要求 `z.number()`，浮点放行。
3. pg-sink 把浮点直插 Postgres 的 integer 列 `first_chunk_ms` 与 `total_ms`。

Postgres 报 `22P02 invalid input syntax for type integer`。ingest 整批 500。adapter 重试 6 次后丢弃事件。所有终态事件都带浮点耗时，所以一条都没写进去。

### 判据

seat-ledger 日志出现：

```
"message":"invalid input syntax for type integer: \"6929.672101999633\"","code":"22P02"
```

配套查询见工具箱「台账速查」。

### 修复（44c7dea）

- 源头：assist-executor 四处 `performance.now()` 差值加 `Math.round`。
- 兜底：pg-sink `buildEndInsert` 落库前对两个 ms 字段取整，null 保持 null。
- contracts 不收紧为 `.int()`。收紧会让浮点变死信直接丢数据，兜底层已能吸收。

### 教训

zod 校验的宽松度不等于数据库列的约束。跨层字段要按最窄约束对齐，或在写入侧统一归一。

## 案例 2：dsh 报 upstream error: do request failed（2026-12-29）

这个报错是 New API（moldex-oneapi）relay 调上游失败的统一出口。三类根因都表现成它：2a 冷启动首刷、2b 入站静默超时掐断「等 GE 首 token」的零字节窗口、2c 大会话查询体积把 GE 首 token 拖过任意合理等待。先按台账计时区分场景。

### 2a 冷启动首刷窗口（已定性，重发即可）

现象：rollout 或 restart 之后约 1 分钟内，第一条请求报这个错。

根因：adapter 冷启动要先用 refresh_token mint 新令牌，mint 走海外代理往返偏慢，之后等 GE 首 token 还要几秒。两段加起来 socket 静默满 10 秒，被 adapter 自己的入站静默超时掐断（机制见 2b），MO 收到 EOF。

判据（adapter 日志按时间对照）：

- 请求时刻与 `refresh_succeeded` 事件相差 1 秒上下。
- 请求的 attempt 是 cancelled。台账 total_ms 约 10 秒，first_chunk_ms 为 NULL。
- 变体：请求撞上 mint 进行中，attempt 报 `error_class: credential_refresh_unavailable`。

处置：重发一条即可，不需要排查。

### 2b adapter 入站静默超时掐断慢首帧（2026-12-29 已收口）

现象：凭据 active、GE 正常，dsh 仍间歇报 `upstream error: do request failed`。成功与失败交替出现，失败时重试可能成功。

根因（三层叠加，真机实证）：

1. adapter 惰性首帧设计：等 GE 首 token 期间，caller socket 双向零字节。
2. GE 首 token 延迟全天波动 4.5~10.5 秒以上。
3. adapter `connectionTimeout`（即 Node `server.timeout`，socket 静默超时）缺省 10000ms。

GE 首 token 超过 10 秒的时段，socket 满 10 秒静默被 adapter 自己掐断。New API 收到 `EOF`，对 dsh 报 `do request failed`。台账形态：cancelled 行 total_ms 精确落在 10.0 秒上下（实测 9954~10049），first_chunk_ms 为 NULL。GE 首 token 低于 10 秒则成功，08:27 两次成功首帧 7.8 与 8.3 秒，属于贴线幸存。

判据（当时实际用过的验证）：

- MO（moldex-oneapi）日志真实错误是 `Post "...": EOF`，不是 timeout。MO 的 relay 超时来自 MB `system_configs.request_timeout`（热加载进 `common.RelayTimeout`），当时值为 3000 秒，不是凶手。
- adapter Pod 内开一条不发数据的裸 TCP 连接，10.0 秒被掐（修复前实测 `SOCKET_CLOSED_AT_MS 10007`）；修复后 25 秒仍开放。
- 直连 adapter 并发 4 路全部成功，其中一路存活 11.96 秒——排除 adapter 代码层 10 秒逻辑，指向 server.timeout 这类 socket 级配置。
- New API 的 env、options 表、渠道 settings 均无 10 秒超时项；`relay/helper/stream_scanner.go` 与 `api_request.go` 里的 10 秒定时器都是 ping 协程的，与此无关。

修复（2026-12-29，纯配置，无代码改动）：

- ConfigMap `assistant-adapter-config` 加 `ADAPTER_HTTP_CONNECTION_TIMEOUT_MS: "120000"`，Deployment env 补 `configMapKeyRef` 引用（ConfigMap 单独加键不会注入，env 数组是逐键引用，这是本次踩过的坑）。
- 同值驱动 connectionTimeout/requestTimeout/keepAliveTimeout/headersTimeout，120 秒对内网调用方全部安全。
- 仓库模板 `deploy/k8s/assistant-adapter.yaml` 已激活该键；渲染件 `/tmp/jupiter-ge-deploy/adapter.yaml` 同步。
- 回滚：删 ConfigMap 键与 Deployment env 条目，rollout restart。

教训：配置注释里写了「requestTimeout 只覆盖收请求，SSE 不受影响」，但漏了同一组值里的 connectionTimeout 会杀「已收完请求、响应未开始」的静默窗口。惰性首帧设计与 socket 静默超时天然对抗，二者必须一起审。

附注：当时还观察到 GE 对无意义短查询（如「hi」）返回约 9 秒的空流（200、无内容、干净 stop），属 GE 侧行为，与本案无关，但排障时会干扰判断。

### 2c 大会话首 token 延迟随查询体积恶化（2026-12-29 已收口）

现象：2b 修复（静默超时 10s→120s）后 dsh 能通，但长会话首字节越来越慢，最终「一分多钟未响应」再次报 `do request failed`。台账形态：success 行 first_chunk_ms 29.8s 一路恶化，直到 cancelled 行 total_ms≈120000（正好是新静默超时值）且 first_chunk_ms 为 NULL。

根因：adapter 照 POC 把全部对话历史拼成一条 query.text 送 GE，dsh 每轮带全量上下文，会话越长查询越大。GE streamAssist 首 token 延迟随查询体积超线性恶化，体积到几十 KB 后首 token 超过任意合理等待。单纯调大超时只是死得更晚。

判据（Pod 内探针实测，docs/ge-upstream-probe.cjs 同路径）：

- ~0.1KB 查询：首 token 4.5~6s。
- 12.6KB：6.6~7.0s。
- 81KB：20 秒时连 HTTP 响应头都没回。
- dsh 真实长会话（几十 KB 量级）：first_chunk 29.8s → >120s 被掐。

修复（两段）：

1. 纯配置（ac887b1）：静默超时 120s→300000，与 GE_UPSTREAM_TIMEOUT_MS 对齐。长会话能等到结果但可能等 2~5 分钟，治标。
2. 段级截断（代码 0f2455a，镜像 35a6765）：新增 `ADAPTER_QUERY_TEXT_MAX_BYTES`（代码缺省 16384，0=关闭）。超限时保留首段 system 与自最新消息回填的尾部段，中间插「……（更早的历史消息已截断）……」标记；最新消息独占超预算时按 UTF-8 边界硬切。会话键摘要输入取消息原文，不随截断漂移。方案详档（算法、决策理由、验证记录、优化方向）见 [query-text-truncation.md](query-text-truncation.md)。

真机实证（直连 adapter，key 经 seat-router admin API 新铸）：

- 51.4KB 全历史会话：status 200，首 token 10.95s，总 12.9s，台账 success first_chunk_ms=10832。
- 截断生效实证：45KB 会话早期埋「暗号」、最新消息问暗号，GE 答复背景资料里没有——早期内容确实被截掉；首 token 4.3s。

教训：POC 的全量历史拼接设计在长会话下与 GE 的体积敏感延迟天然对抗。agent 类客户端（每轮带全量上下文与 tools）接入时，query 组装必须设体积上限；上限取值要有探针数据支撑，而不是拍脑袋。

## 案例 3：对话 502 internal_error，令牌过期（历史）

OAuth 自动刷新（add-ge-credential-refresh）上线前的老问题。手工续期时代令牌每小时过期，过期后对话 502。

判据：adapter 日志 error_class 为 `upstream_status_401`。

现状：OAuth active 态下不应复现。若再见到 502，先查日志最近的 `ge credential event`。state 是 refresh_failing 才是凭据问题。瞬态 refresh_timeout 通常一次重试就恢复，2026-12-29 实测 1.2 秒后回到 active。

## 诊断工具箱

### 台账速查

```bash
ssh 192.169.33.2 "kubectl exec -n jupiter postgres-0 -- psql -U jupiter -d jupiter -tAc \
  \"set search_path to seat_ledger; select finished_at, status, first_chunk_ms, total_ms, error_class from attempts order by finished_at desc limit 8\""
```

预期每行形如 `2026-12-29 08:15:02.222+00|failed||9986|`。total_ms 是约 10000 的整数且 first_chunk_ms 为空，代表请求死于案例 2b 的入站静默超时（修复前）或 GE 首 token 未到（修复后若再现，先跑探针）。查询空结果代表台账没写入，先查案例 1。

### adapter 日志过滤

```bash
kubectl logs -n jupiter -l app=assistant-adapter --since=30m \
  | grep -vE 'unmatched|/metrics' | grep -E 'attempt finished|credential event|ledger'
```

预期：每条业务请求一行 `attempt finished`，带 status 与 error_class。`unmatched` 404 是来自 New API 网段的高频噪音，成因未查，与业务无关，过滤掉即可。

### 上游延迟探针

脚本 [ge-upstream-probe.cjs](ge-upstream-probe.cjs)。在 adapter Pod 内运行，复现与 adapter 完全相同的出海路径：读 Pod 内凭据、走 HTTPS_PROXY、手动 CONNECT 隧道、mint 后调 streamAssist。只输出耗时与状态，令牌与密钥不出 Pod。

```bash
kubectl exec -i -n jupiter <adapter-pod> -- node - < docs/ge-upstream-probe.cjs
```

预期输出形如：

```
[A-mint-connect] connect_ms=218
[A-mint] ttfb_ms=1967 HTTP/1.1 200 OK expires_in=3599
[B-stream] connect_ms=212
[B-stream] ttfb_ms=4484 HTTP/1.1 200 OK
[B-stream] first_body_ms=10512 bytes=1157
```

判读：connect_ms 高是出海链路问题。first_body_ms 超过 10000 就是案例 2b。脚本一次只发一条查询，可重复跑观察波动。

## 相关文档

- [ge-quota-mechanism.md](ge-quota-mechanism.md)：GE 额度机制。
- [auth-and-billing.md](auth-and-billing.md)：鉴权与计费。
- deploy/k8s/README.md：台账生产端部署与回滚。
