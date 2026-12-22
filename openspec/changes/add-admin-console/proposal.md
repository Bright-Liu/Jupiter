## Why

原型 `docs/ui-prototype/seat-console.html` 已给出九页终态控制台。原约定「管理页切片随各后端 change」使页面只能随最后一个后端 change 交付。2026-12-22 决定推翻该约定，单独立控制台 change：mock 数据先行把九页全部做出，各后端 change 落地后只补换真 API 的接线任务。页面先行也让多 agent 并行多一条不依赖后端实验结论的支线。

## What Changes

- 新增 `web/console/` 独立前端应用（Vite + React + TypeScript，Vitest 测试）。
- 九个页签与全部子视图按原型实现：总览；坐席池（在岗、日池、储备、冷却、冻结、生命周期六子视图）；调度策略；容量与弹性；通道与模型；台账（上游请求、按模型分布、按身份聚合、坐席额度核对、折算系数五子视图）；请求监控；告警与熔断；接入方与 APIKey（接入方列表、创建与轮换 APIKey、New API 接入说明三子视图）。
- 通用分页器组件覆盖全部记录列表（每页 5/10/20 与总数）；策略参数、判定对照等固定参照表不分页。
- hash 深链：`#tab=pool&view=reserve` 形式直达页签与子视图。
- mock 数据层：fixtures 驱动全部页面，`VITE_API_MODE=mock|live` 切换；live 模式下未接线页面显示明确占位。
- 接入方与 APIKey 页接线 add-platform-foundation 管理 API（该 API 就绪后）：token 仅存内存、一次性 key 结果区域、ops 角色隐藏写操作。
- 数据契约依赖 add-platform-contracts（管理 API OpenAPI、错误码目录）。

不在本 change 内：

- 后端 API 本体（归各后端 change）；除接入方页外的真数据接线（待对应 change 落地后追加接线任务）。
- 管理员 SSO 与细粒度 RBAC。
- 员工额度申请、审批、员工账单、部门月结、New API 渠道管理（明确禁止出现）。

## Capabilities

### New Capabilities

- `admin-console`: 管理控制台的页面覆盖、分页与深链约定、mock/live 数据切换、凭证与密钥展示安全边界、接入方页接线。

### Modified Capabilities

无。

## Impact

- 新增 `web/console/`；仓库根 workspaces 由 add-platform-contracts 建立，本 change 是其首个 web 消费方。
- add-platform-foundation 的最小管理页同步移出（其 tasks 6.5–6.7、spec 的界面需求与实施计划 Task 9 由本 change 承接），管理 API（6.1–6.4）保留作为接入方页接线目标。
- 页面还原度以原型为基准：九页、分页边界（固定参照表不分页）；原型的「演示 N 行，全量 M」文案规则不带入生产，生产显示真实计数。
