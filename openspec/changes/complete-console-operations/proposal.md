# Proposal: complete-console-operations（控制台五页 live 接线与前端卫生）

> ✅ **立项评审通过（2026-12-28，受用户委托代评）**：四工件经独立评审并完成 P1 修订（结论见本目录 review-notes.md）。实施放行：巡检自动化/子代理可创建 worktree 实施本 change，但必须遵守——任务内 BLOCKED-ON-USER/BLOCKED-ON-现场/烧额度与真实凭据项仍是硬门不得绕过；真实外部调用一律 mock；同文件串行合并纪律照 proposal 执行；绝不 git push。

## Why

管理控制台九页已随 `2026-12-23-add-admin-console` 归档，其中 callers、channels、ledger、requests 四页已完成 live 接线，但总览、坐席池、调度策略、容量与弹性、告警与熔断五页在 live 模式仍整页抛 `BackendNotReadyError`。

现状有三个具体问题：

- `web/console/src/api/live.ts:16-22` 的未就绪原因已过时。文案称坐席池、策略、容量、告警后端「尚未落地」，实际 `services/seat-router/src/admin/scheduling-routes.ts` 已注册 identities、scheduling/state、scheduling/events、scheduling/policy、breakers 恢复端点，`services/seat-router/src/capacity/capacity-routes.ts:591-687` 已注册容量快照、建议、配置、排空、事件七个端点，且都在 `server.ts:159-184` 完成装配。
- `add-capacity-control` 任务 2.4（控制台容量页、总览关键数字与储备预测 live 接线）仍是未完成项，原 DEFERRED 归 add-admin-console，但该 change 已归档，任务悬空。
- 2026-12-25 前端评审 P3 项未处理：共享 fetch 无超时与卸载取消；站点无 Content-Security-Policy；台账与请求监控两页直接 `iso.slice(11,19)` 显示 UTC；Pool/Alerts/Capacity 三页写按钮没有 disabled 与防重复提交；三个 fake 后端与真实 DTO 的投影覆盖需要复核。

后端仍有真实缺口（逐日储备预测序列、Alertmanager/Prometheus 规则栈、部分聚合指标、取消排空端点等）。本 change 的原则是：已就绪端点先接线，缺口块按 admin-console 既有 spec 显示「数据源未提供」占位或缺列「—」，不伪造数据，并在 design/tasks 中逐项注明承接 change。

## What Changes

- 五页 live 接线，沿用台账页确立的「页面组件不区分数据源 + 数据集式 loader + fixtures 模拟同一查询模型」模式：
  - 总览：接 `GET /admin/v1/capacity` 快照与配置、`GET /admin/v1/capacity/recommendations` 建议、`GET /admin/v1/callers` 接入方计数，日池维度复用台账身份聚合；预测区带「估算 · 待 E4/E7 校准」标识。
  - 坐席池：在岗、冷却、冻结三子视图接 `GET /admin/v1/scheduling/state`（七态枚举、limit/offset 服务端分页）；储备接 `GET /admin/v1/identities`；日池接台账身份聚合 `daily` 维度。
  - 调度策略：接 `GET/PATCH /admin/v1/scheduling/policy`（admin 可写、ops 只读）；派单理由接 `GET /admin/v1/scheduling/events`；固定参照表（三叠加判据、429 分类、E3 决策等）保留为页内常量，不冒充后端数据。
  - 容量与弹性：接 capacity 七个端点；激活目标 PATCH、Pod 扩容事件、排空提交（两段式确认）；auto 模式在 E4/E7 前保持禁用并展示门控原因；取消排空因无端点禁用。
  - 告警与熔断：熔断态由 scheduling events 的 `pool_breaked`/`channel_frozen`/`channel_restored` 重建，恢复接 breakers restore；事件流接 scheduling/events；告警规则、通知与 SLO 指标区在 add-observability-stack 就绪前显示块级占位。
- 前端卫生：
  - `api/transport.ts` 加可配置超时（默认 15 秒）、外部 AbortSignal 组合与组件卸载 abort，错误语义接入既有错误码文案表。
  - 补 Content-Security-Policy 响应头（nginx ConfigMap 为实际生效点，同步补 docker 独立 conf），脚本 `'self'`、样式允许 `'unsafe-inline'`，并给出内联脚本的 hash/nonce 兜底方案。
  - 新增统一本地时区格式化工具，替换 LedgerPage/RequestsPage 的 UTC 切片，原始 ISO 保留在 title。
  - 三页危险操作按角色、数据状态、pending 三态禁用，两段式确认复用 KeyTables 吊销模式。
  - 扩展 `testing/fakeAdminApi.ts` 的 scheduling/capacity 假端点，复核三个 fake 与真实 DTO 的逐投影测试，补 mock 时间比较的 Date.parse 口径。
- 测试验收：五页 `*.live.test.tsx`、mock/live 同构测试、分页/空态/401 清凭证/ops 只读/一次性 key 等安全回归、typecheck/build/verify-all；真机浏览器验证标 DEFERRED（九江或本地 preview 联调）。

## Non-goals

- 不实现任何新的后端端点或修改 services/ 业务代码。后端缺口只在 tasks 中列为依赖与联调核对项，由承接 change 交付：capacity 运行时指标与预测归 `complete-capacity-runtime`，告警规则/通知/指标栈归 `add-observability-stack`，台账与聚合补全归 `complete-ledger-pipeline`，调度策略 E3/E8 项归 `add-seat-pool-scheduling` 未完成任务。
- 不新增页面、页签或导航。九页与全部子视图以已归档 `admin-console` spec 为准；不加工资、员工账单、部门月结、New API 渠道管理功能。
- 不实现 Alertmanager/Prometheus/告警求值与通知栈本身。
- 不改变管理员 token 只存内存、一次性 key、ops 只读等既有安全模型。
- 不做九江集群真机部署与浏览器人工验收；该部分在 tasks 标 DEFERRED。
- 不在本 change 归档前执行 apply、创建 worktree/分支或修改 web/、deploy/ 之外的代码；当前阶段只交付四工件草案。

## Capabilities

### Modified Capabilities

- `admin-console`: 新增总览、坐席池、调度策略、容量与弹性、告警与熔断五页的 live 接线需求，以及请求超时/卸载取消、CSP、本地时区、操作禁用防重复、mock/live 投影同构五项前端卫生需求；修订 mock/live 切换需求，明确「部分接线按块占位」语义。

## Impact

- 主要修改 `web/console/src/`（api 层新增 live 客户端与时间工具、五个页面目录、testing 假后端、测试）与 `deploy/k8s/web-console.yaml`（nginx CSP 响应头）；可能新增 `deploy/docker/web-console.nginx.conf` 并在 `deploy/docker/web-console.Dockerfile`  COPY，供非 k8s 的本地 docker 运行同源策略。
- 端点契约以 `services/seat-router/src/admin/scheduling-routes.ts`、`services/seat-router/src/capacity/capacity-routes.ts` 与 `shared/contracts/openapi/` 现状为准。注意 admin-api.yaml 目前只覆盖 callers/audit，scheduling/capacity 路径尚未写入 OpenAPI；本 change 在 tasks 中列出联调与契约回填核对，不在本 change 改 services。
- 与 `complete-ledger-pipeline` 存在潜在交叉：若该 change 重新生成 contracts 前端类型，rebase 后以重新生成产物为准，本 change 的投影测试随之对齐。
- 合并纪律：本 change 预期独占 `web/console/` 与 `deploy/docker/web-console*`；`deploy/k8s/web-console.yaml` 来自已归档 add-k8s-deployment，无并行 change 修改。
