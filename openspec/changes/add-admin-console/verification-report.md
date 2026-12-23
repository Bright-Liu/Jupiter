# add-admin-console 验证报告

- 日期：2026-12-22
- 验证对象：`web/console/` 实现对照本 change 四工件（proposal / specs / design / tasks）
- 验收门：console `npm run typecheck` 通过、`npm test` 35/35 通过、`npm run build` 通过、`openspec validate add-admin-console --strict` valid

## Summary

| 维度 | 状态 |
| :--- | :--- |
| Completeness | 任务 15/16；Requirement 4/5 全实现，1 项（接入方页接线）blocked 等外部依赖 |
| Correctness | Scenario 8/11 有测试或代码证据；3 个场景属 2.2 live 接线范围 |
| Coherence | design D1–D7 全部遵循，未发现矛盾 |

## CRITICAL（归档前必须解决）

1. **Task 2.2 未完成：接入方页 live 接线**
   - 影响 Requirement「接入方页接线」及其 2 个场景（创建接入方主流程、停用立即生效），以及 Requirement「凭证与密钥安全」的「刷新后重新输入」场景（admin token 输入与内存保存 UI 属本任务范围）。
   - 这是计划内 blocked：依赖 add-platform-foundation 管理 API（f061da2 已落码、评审 Approved 0 Important 5 Minor，但 contracts 2.6 管理 API OpenAPI 尚未解封）。适配层已预留：`web/console/src/api/live.ts` 的 `NOT_READY_REASONS` / `BackendNotReadyError`，live 模式全部页面按未就绪占位处理，不伪造数据。
   - 建议：foundation 管理 API 验收且 contracts 2.6 解封后实施 2.2（token 内存保存与刷新重输、ops 403 降级只读、错误提示按 contracts 错误码目录、创建 caller 主流程浏览器测试），完成后本报告按 Task 2.2 复验，再进入归档。

## WARNING（建议处理）

1. **`@jupiter/contracts` 统一出口混入服务端模块**
   - barrel（`shared/contracts/src/index.ts`）导出 `session-keys.js`（`node:crypto`），浏览器消费方构建被阻断；当前用 console 侧 vite alias 占位（`web/console/vite.config.ts` + `src/shims/node-crypto.ts`，被调用即抛错）规避。
   - 建议：后续给 contracts 增加子路径导出（如 `./ledger-event`、`./identity-state`），浏览器消费方按需引子路径，绕开服务端模块；属 add-platform-contracts 范围的补充改动。

## SUGGESTION（可改进）

1. **实现尚未 commit**：`web/console/` 全部实现与 tasks.md 勾选仅在工作区，建议验证通过后按 commit 规范分主题提交（工程骨架与共享件 / 九页与 fixtures / 安全测试与验收勾选）。

## 逐项证据

### Requirement 1：页面覆盖 — 通过

- 九页签与子视图清单：`web/console/src/router/route.ts`（TABS 常量），`route.test.ts` 断言九键与 pool 6 / ledger 5 / callers 3 子视图与原型一致。
- 深链直达：`App.test.tsx`「深链 #tab=pool&view=reserve」；路由完全由 hash 派生（`parseHash` 初始化），刷新保持；`formatHash` 与 `parseHash` 互逆有测试。
- 禁止项不出现：`src/security/security.test.tsx` 四重断言——TABS 键与标签精确匹配、route.ts 禁词扫描、pages/ 目录白名单（恰 9 目录）、九页全部渲染后按钮/h2/h3（剥离 `.ref` 解释性副标题）扫描「员工额度申请/额度申请/审批/员工账单/部门月结/渠道管理」零命中。

### Requirement 2：通用分页 — 通过

- `src/pagination/`：`usePagination`（5/10/20、总数、filterKey 受控重置、越界收敛）+ `Pager`（「第 X–Y 条 · 共 Z 条」真实计数，无原型演示文案）+ `PaginatedTable`，组件测试 9 项覆盖翻页、页码直达、改页长、边界、空态（单页不渲染页码按钮）、受控过滤。
- 固定参照表不分页：策略参数与判定对照（PolicyPage kvTable）、403 四分类（AlertsPage:56 plain `<table>`）、调整判定表（CapacityPage）、轮换流程（CallersPage）、对账口径均为 plain table；记录列表（告警规则/事件流/模型清单/ draining/变更日志/审计等）全部走 PaginatedTable。

### Requirement 3：mock/live 切换 — 通过

- `src/api/client.ts` `getApiMode()`（`VITE_API_MODE==='live'` 才走 live，缺省 mock）；mock 走 `registry.ts` 页面自注册 fixtures（api/ 不 import 页面，已 grep 证实仅注释提及）。
- mock 全页可用：`App.test.tsx` 九页探针逐页断言内容渲染、全程无 `not-ready` 占位。
- 未就绪占位：`App.test.tsx` 断言 `liveLoad` 拒绝（`BackendNotReadyError`）与 `NotReadyPlaceholder` 渲染原因；未注册 mock 的页面同路径处理。
- fixtures 契约对齐：`src/contracts-align.test.ts` 用 contracts `ledgerEventSchema` 校验台账与请求监控全部事件，通道一事件 pod/slot 为 null 的判别语义有断言。

### Requirement 4：凭证与密钥安全 — 通过（1 场景待 2.2）

- 「一次性 key」：`CallersPage.test.tsx` 创建/轮换出明文仅现于 `data-testid="one-time-key"` 区域，关闭后 `document.body` 无明文；`security.test.tsx` 复核列表仅显尾 4 位前缀。
- 「ops 只读」：`CallersPage.test.tsx` ops 角色隐藏登记/编辑/轮换/停用并显示「只读」。
- 「刷新后重新输入」：token 输入与内存保存 UI 属 2.2；「存储中无 token 残留」不变量已结构性成立——`security.test.tsx` 递归扫描 `src/` 全部源码（排除安全测试自身与测试文件）对 `localStorage`、`sessionStorage`、`document.cookie` 断言零调用点。

### Requirement 5：接入方页接线 — blocked（同 CRITICAL 1）

- live 接线未实施（外部依赖）；mock 级等价流程已测：创建 caller 后列表出现新接入方、停用后列表状态变化（`CallersPage.test.tsx`）。

### Design D1–D7 遵循情况

- D1 技术栈与手写路由：符合，无 UI 库，`useHashRoute` + URLSearchParams 解析。
- D2 目录切分与共享件冻结：router/pagination/api 三共享目录之外无跨页共享；九页面目录自持组件与 fixtures；已 grep 证实页面间零相互 import。
- D3 mock 注册表：api/ 不 import 页面；页面经 `registerMock` 自注册（本轮补齐 8 个页面组件的 `import './data.js'`，测试抓出的真实缺陷）。
- D4 token 内存保存：存储调用点为零（同上）；live 拒绝不伪造数据。
- D5 一次性 key 区域：符合；列表页轮换后跳转至创建子视图展示一次性区域（本轮修复的缺陷）。
- D6 接线顺序：2.2 按序 blocked，适配层预留完整。
- D7 worktree 纪律：单会话串行，主检出作业，符合例外条款。

## 结论

存在 1 个 CRITICAL（Task 2.2，外部依赖 blocked，解锁路径与复验方式已明确）。2.2 实施并复验通过前不得归档；其余维度全部就绪。
