# 认证与计费对接操作

两条通道的认证前置与计费对接步骤。机制分析在知识库，本文是操作口径。

## POC 01：GE streamAssist（ADC 认证）

### 前置环境

1. 安装 gcloud CLI（macOS：`brew install --cask google-cloud-sdk`）。
2. Python 3.10+。

### ADC 登录

```bash
gcloud auth application-default login
```

预期结果：弹出浏览器授权，终端显示凭据已写入 `~/.config/gcloud/application_default_credentials.json`。

```bash
gcloud auth application-default set-quota-project <GCP_PROJECT_ID>
```

预期结果：提示 quota project 设置成功。

### 三个参数

| 参数 | 说明 |
|---|---|
| `GCP_PROJECT_ID` | GCP 项目 ID |
| `GE_LOCATION` | `global` / `us` / `eu`，默认 `global` |
| `GE_APP_ID` | Gemini Enterprise Engine App ID |

### 计费对接（New API Custom 渠道）

已验证路径：网关暴露 OpenAI 兼容接口，注册为 New API 的 Custom 渠道后按次计费走通。模型名用 `ge-streamassist`、`ge-neon`、`ge-carbon`、`ge-hydrogen` 等自定义名。

## POC 02：agy CLI（订阅登录）

1. 安装 Antigravity.app，自带 `agy`（常见路径 `~/.gemini/bin/agy`，注意该路径不在 dsh-agy-native 插件自动发现清单内）。
2. 登录订阅账号：

```bash
agy login
```

预期结果：浏览器授权完成，`agy` 处于已登录状态。

3. 零 Token 诊断（不消耗额度）：

```bash
npx dsh-agy-native doctor
```

预期结果：输出订阅档位与模型路由清单。实测输出 Gemini Enterprise Plus 档位、11 条模型路由（28 个原始变体）。

## 环境红线

- 运行环境剥离 `GEMINI_API_KEY` / `GOOGLE_API_KEY` 环境变量，防止误扣按量计费额度（dsh-agy-native 插件已内置该行为，自建通道需自查）。
- 代理配置：`streamAssist` 网关侧在 `~/.local/share/ge-streamassist/.env` 配 `HTTPS_PROXY`。

## PAYG 付费兜底 runbook（add-payg-fallback-guard）

本节是 seat-router 官方 API 付费兜底（坐席池耗尽/限流/超时后按量付费调用
Google 官方 Gemini API）的开通与日常操作口径。先解释四个会反复出现的术语：

- PAYG（Pay As You Go，按量付费）：按 token 计费的官方 API 用法，与包量
  订阅的坐席池相对。本节所有操作都围绕这条付费链路。
- family（计费家族）：台账与授权里的流量家族标签。`official-api` 指官方按量
  API；对账时用它把 PAYG 流量从其他家族里筛出来。
- policy（兜底策略）：一组显式授权与预算上限，含允许的模型、触发类别、日/月
  token 与请求上限。caller 必须显式绑定一个启用中的 policy 才可能触发兜底，
  不存在通配授权。
- kill switch（紧急全停）：独立于普通开关的一键停止标志。置位后所有副本立即
  拒绝新的付费调用，人工解除前不恢复。

三条红线先行：默认部署对任何 Google 付费端点零请求；触发付费需要「全局开关
显式打开 + caller 显式绑定启用中的 policy」同时成立；key 明文只允许出现在
GCP 控制台与集群 Secret，仓库、日志、审计、台账、聊天记录一律不放。

### 1. 开通 Gemini Developer API 并创建 key（用户操作，BLOCKED-ON-USER）

1. 选定 GCP 项目并开通 API：

```bash
gcloud services enable generativelanguage.googleapis.com --project <GCP_PROJECT_ID>
```

   预期输出含 `Operation "operations/…" finished successfully`。重复执行显示
   `already enabled` 同样算成功。报 `PERMISSION_DENIED` 是当前账号缺
   Service Usage Admin（`roles/serviceusage.serviceUsageAdmin`），换账号或补角色后重试。

2. 创建带服务限制的 key：

```bash
gcloud services api-keys create --display-name=jupiter-seat-payg \
  --api-target=service=generativelanguage.googleapis.com --project <GCP_PROJECT_ID>
```

   预期输出包含资源名 `projects/<项目号>/locations/global/keys/<key-id>`。
   用 `gcloud services api-keys get-key-string <资源名>` 取 key 明文：它只应
   出现在本地终端，随后粘进集群 Secret（占位 `<GEMINI_API_KEY>`，见
   deploy/k8s/README.md 替换清单）。报 `Api Keys API is disabled` 时先在控制台
   「APIs & Services → Credentials」启用 Key API。

3. 补充限制：控制台该 key 的详情页配置「API restrictions」（只勾 Generative
   Language API）与可用的引用方限制。核对：

```bash
gcloud services api-keys describe <资源名>
```

   预期 `restrictions` 段能看到目标服务。看不到限制即第 3 步没保存成功。

### 2. GCP Budget 与告警渠道（用户操作）

控制台路径：Billing → Budgets & alerts → Create budget。

1. 范围选第 1 步的项目；金额先设小额试运行（例如 20 USD/月）。
2. 阈值勾 50%/80%/100%，通知渠道绑定值班邮箱或既有告警邮件组。
3. 预期：保存后预算列表出现新条目、本月金额 0。看不到「Budgets & alerts」
   说明账号缺 Billing Account Administrator（`roles/billing.admin`）。
4. 定位声明：GCP Budget 通知有数小时延迟，只做对账与兜底提醒；实时硬闸在
   Jupiter 侧（policy 预算 + Redis 计数），两者不互替。

### 3. 出口代理与域名白名单（运维前置）

- 放行范围与顺序约束以
  `openspec/changes/add-payg-fallback-guard/egress-handoff.md` 为准。要点：
  gemini-dev 只需 `generativelanguage.googleapis.com:443` 加 DNS；vertex 模式
  另需 `oauth2.googleapis.com:443` 与 `{location}-aiplatform.googleapis.com:443`。
- NetworkPolicy 成套实施前由海外 Squid 白名单放行；不单独启用 egress 白名单，
  否则集群内 PG/Redis 直连会被一起切断。
- seat-router 的代理变量（`NODE_USE_ENV_PROXY`/`NO_PROXY`/`HTTPS_PROXY`）已在
  deploy/k8s/seat-router.yaml 模板内；占位替换见 README 替换清单。

### 4. Jupiter 侧开通：policy → caller 授权 → 两段式确认开关

前置：迁移 Job 已含 `20261228000004_payg_fallback`（README 第 3 步）、Secret
已填 `<GEMINI_API_KEY>` 真值并 rollout。以下 curl 经 port-forward 或
web-console 反代，令牌取 `<ADMIN_TOKENS>` 任一；字段名以
`shared/contracts/openapi/admin-api.yaml` 为准（本节按该契约书写）。

1. 建 policy（预算上限必填，0 的语义是拒绝而不是无限）：

```bash
curl -s -X POST http://127.0.0.1:3000/admin/v1/payg/policies \
  -H "Authorization: Bearer <ADMIN_TOKEN>" -H 'Content-Type: application/json' \
  -d '{"policyId":"pol-payg-trial","displayName":"payg-trial","enabled":true,
       "provider":"gemini-dev","allowedModels":["agy-gemini-4-carbon"],
       "triggerClasses":["pool_exhausted","upstream_429","upstream_timeout"],
       "dayTokenLimit":200000,"alertThresholdPct":80,"modelMap":{}}'
```

   预期 201 与回显 JSON。`400 payg_policy_invalid` 是字段非法（如
   dayTokenLimit 为 0、模型 pattern 含大写或斜杠），按响应说明改字段重试。

2. 授权 caller（fallback 三字段缺一不可）：

```bash
curl -s -X PATCH http://127.0.0.1:3000/admin/v1/callers/<caller_id> \
  -H "Authorization: Bearer <ADMIN_TOKEN>" -H 'Content-Type: application/json' \
  -d '{"fallbackEnabled":true,"allowedFallbackFamilies":["official-api"],
       "fallbackPolicyId":"pol-payg-trial"}'
```

   预期 200 与更新后的 caller DTO。`404` 核对 caller_id；`400` 多为 family
   拼写（只接受 `official-api`）或缺 fallbackPolicyId。

3. 打开全局开关（两段式确认：缺 confirmEnable 必被拒）：

```bash
curl -s -X PATCH http://127.0.0.1:3000/admin/v1/payg/settings \
  -H "Authorization: Bearer <ADMIN_TOKEN>" -H 'Content-Type: application/json' \
  -d '{"enabled":true,"confirmEnable":true}'
```

   预期 200，返回体 `enabled` 为 true 且 `version` 自增。漏带
   `confirmEnable` 时预期 400 `invalid_payg_confirm`——这是强校验，不是故障。
   控制台「首次点击进入 armed 态、二次确认才提交」的两段式 UI 归控制台
   change；在此之前用 curl 就是两段式的第二段，第一步是本条之前的所有核对。

4. 读预算确认基线为零：

```bash
curl -s "http://127.0.0.1:3000/admin/v1/payg/budget?policy_id=pol-payg-trial&period=day"
```

   预期 200 与 used/reserved/limit 字段，用量为 0。非 0 说明已有流量触发过，
   先查审计再继续。

### 5. kill switch（紧急全停）

```bash
curl -s -X POST http://127.0.0.1:3000/admin/v1/payg/kill-switch \
  -H "Authorization: Bearer <ADMIN_TOKEN>" -H 'Content-Type: application/json' \
  -d '{"active":true,"reason":"预算异常人工全停"}'
```

- 预期 200。核对两处：`GET /admin/v1/payg/settings` 的 `killSwitch` 为 true；
  指标 `jupiter_payg_kill_switch` 为 1。
- 生效时效：一次 Redis 强读加在途请求检查点；已发出的付费调用无法撤回。
- 解除：同端点改 `{"active":false,"reason":"…"}`。每次置位/解除都写审计
  `payg_kill_switch_set`，`GET /admin/v1/audit?action=payg_kill_switch_set` 可查。

### 6. 吊销 key（泄漏处置与演练）

1. 立即置 kill switch（第 5 节命令）止损。
2. Google 控制台删除或重建 key；重建后更新集群 Secret 并滚动：

```bash
kubectl -n <NAMESPACE> apply -f seat-router.yaml
kubectl -n <NAMESPACE> rollout restart deploy/seat-router
```

   预期输出 `deployment.apps/seat-router restarted`。只 apply 不 restart 时
   Pod 仍持有旧值（Deployment 不随 Secret 变更自动滚动）。

3. 演练判定（真机验收窗口内做一次）：吊销旧 key 后触发一次兜底请求，预期
   日志与台账出现 `provider_auth_error` 分类、指标
   `jupiter_payg_fallback_total{result="provider_auth_error"}` 增长，且 provider
   只被调用一次（无跨 key 重试）。演练结束解除 kill switch。

### 7. GCP 账单与台账按日对账

- 台账侧筛选字段：`family=official-api`、`fallback=true`、
  `quotatype=official-api-payg`（PAYG 事件的固定配额类型标记）。台账落库收口
  归 complete-ledger-pipeline；其上线前用 seat-router 日志 correlation_id 与
  管理面预算读数代替。
- GCP 侧：Console → Billing → Reports，按 SKU「Generative Language API」看
  当日用量；按日明细以控制台为准（账单可能有数小时延迟）。
- 每工作日对账步骤：
  1. `GET /admin/v1/payg/budget?policy_id=…&period=day` 读当日 token 总量。
  2. 与 GCP Reports 当日 token 用量对照，记差值。
  3. 差异先解释时区（平台日窗口按 UTC 滚动，GCP 账单日按太平洋时间）与
     账单延迟，再查失败调用的残留预留。
  4. 差异持续超过 10% 且解释不了：置 kill switch，核查审计与代理侧
     Squid 日志是否有异常来源。
- 平台的日/月上限是自我保护闸，不承诺等于 Google 账单数字；真实费用以
  GCP Billing 为准。
