# egress 域名放行清单（add-payg-fallback-guard 任务 5.7 交付物）

> 收件方：`harden-egress-network` change（NetworkPolicy egress 矩阵合并）与九江运维
> （Squid 白名单操作）。本文只登记需求，不改收件方目录内任何文件。

## 背景

- PAYG（Pay As You Go，按量付费）兜底让 seat-router 在坐席池耗尽、上游 429/超时
  时调用 Google 官方 Gemini API。这条链路的出口域名与现有 GE streamAssist 不同，
  需要单独放行。
- seat-router 出口复用 assistant-adapter 的代理形态：Pod 内 Node 22.21+ 的全局
  fetch 读 `NODE_USE_ENV_PROXY` 与 `HTTPS_PROXY` 走代理（九江真机已实证该机制，
  见 deploy/k8s/README.md「验证状态」节）。

## 需放行域名（目的与模式逐条列出）

| # | 域名:端口 | 何时需要 | 用途 |
| --- | --- | --- | --- |
| 1 | `generativelanguage.googleapis.com:443` | gemini-dev 模式（一期默认） | Gemini Developer API 的 generateContent 与 streamGenerateContent 请求 |
| 2 | `{location}-aiplatform.googleapis.com:443`（如 `us-central1-aiplatform.googleapis.com`） | 仅 vertex 模式 | Vertex AI Gemini API 请求；按用户选定 location 精确到主机，不做通配 |
| 3 | `oauth2.googleapis.com:443` | 仅 vertex 模式 | 服务账号换 OAuth2 access token |
| 4 | DNS（集群 DNS 出 UDP/TCP 53） | 全部模式 | 解析上述主机名 |

一期默认 `PAYG_PROVIDER: "gemini-dev"`，只有 #1 与 #4 是必放项；#2/#3 在用户
门（design 9.2）选定 Vertex 后才生效。建议按精确主机放行，不用 `*.googleapis.com`
通配（design 8.2 口径）。

## 顺序约束（防断 PG/Redis，必读）

- NetworkPolicy 成套实施前，由海外 Squid 白名单放行上表域名；Squid 侧操作由
  运维执行，本 change 不改代理配置。
- 不单独启用 egress 白名单：任一 egress NetworkPolicy 选中 seat-router Pod 后，
  该 Pod 出站立即转白名单制——若规则只放了 Google 域名而没把集群内 PG/Redis/
  seat-agent 依赖成套放行，健康检查与调度全部被断。
- 正确顺序只有一种：harden-egress-network 的 egress 段（allow 集已含
  seat-router 既有依赖 + 本清单域名）整套一次性 apply；全新部署场景可随整套
  network-policies.yaml 一起 apply，存量集群按 README「egress 加固 runbook」
  的两段式顺序（先 allow 后 default-deny-egress）。
- seat-router 模板的 `NO_PROXY` 已含 `.svc,.cluster.local`，集群内地址不绕
  代理；代理地址本身（`HTTPS_PROXY`）必须同样在 NO_PROXY 覆盖范围内或为集群内
  Service 地址（harden-egress-network design D7 的 egress-proxy 即如此）。

## 验证口径（放行后核对）

1. Pod 内解析：`kubectl -n <NAMESPACE> exec deploy/seat-router -- node -e "require('dns').promises.lookup('generativelanguage.googleapis.com').then(r=>console.log(r))"`
   预期输出含地址对象；超时说明 DNS 未放行。
2. TLS 连通（不消耗付费额度，根路径 404 即链路通，同 adapter 2026-12-27 实测口径）：
   `kubectl -n <NAMESPACE> exec deploy/seat-router -- node -e "fetch('https://generativelanguage.googleapis.com/').then(r=>console.log(r.status))"`
   预期输出 `404`；挂起或 `fetch failed` 说明代理白名单未含该域名。
3. 反向核对：上述命令对 `*.googleapis.com` 之外的外网域名（如 `example.com`）
   预期失败——失败才证明白名单没有过宽。

## 变更记录

- 2026-12-28：首次登记（add-payg-fallback-guard 立项实施期，gemini-dev 一期）。
  Vertex 选定后由用户门输出 location，本文件更新 #2 行后再交运维复核。
