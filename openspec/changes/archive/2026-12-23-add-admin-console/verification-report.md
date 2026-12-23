# add-admin-console 验证报告

- 验证对象：`web/console/` 实现对照本 change 四工件（proposal / specs / design / tasks）
- 共两轮：第一轮 2026-12-22（15/16 任务，登记 CRITICAL 2.2）；第二轮 2026-12-23（2.2 实施后复验）

## 第二轮（2026-12-23，Task 2.2 复验）

- 验收门：console `npm run typecheck` 通过、`npx vitest run` 151/151 通过（11 个测试文件）、`npx vite build` 通过、`openspec validate add-admin-console --strict` valid
- 实施提交：master `b43266c`（feat: 接入方页接入真实管理 API），前置提交 `fe6fc78`（控制台实现）、`afddd49`（第一轮验证记录）

### Summary

| 维度 | 状态 |
| :--- | :--- |
| Completeness | 任务 16/16 全部完成 |
| Correctness | Requirement 5 个全部实现，11 个场景均有测试证据 |
| Coherence | design D1–D7 全部遵循，未发现矛盾 |
| 开放问题 | 无 Critical / 无 Important；遗留项见下 |

### CRITICAL（第一轮登记）——已关闭

1. **Task 2.2 未完成：接入方页 live 接线** → 已实施并复验通过。证据：
   - 管理面客户端 `src/api/admin-client.ts`：8 操作与 `admin-api.yaml` 双向比对（`admin-errors.test.ts`），请求体 camelCase、响应 snake_case 边界转换，DELETE 不在方法联合 `type Method = 'GET' | 'POST' | 'PATCH'` 内（源码正则 + 运行时双重断言），审计查询 `limit` 取满契约上限 200。
   - 凭证只存内存 `src/api/admin-session.ts` + `AdminTokenPrompt.tsx`：token 只写模块变量，提交即清空输入框，`security.test.tsx` 全源码扫描 localStorage / sessionStorage / document.cookie 零调用点；`CallersPage.live.test.tsx` 断言刷新（vi.resetModules 模拟）后重输且存储零残留。
   - 会话联动：401 `admin_unauthorized` 清凭证回输入界面（提示含拒绝原因与关联 ID）；403 `admin_forbidden` 降级只读且不触发重取（`credentialVersion` 只统计凭证增减，有专项测试）。
   - 错误提示按码翻译 `src/api/admin-errors.ts`：目录码取 contracts 目录 description，管理面 10 个带外码本地文案表与 `admin-api.yaml` x-error-codes 逐条比对，校验类码回显服务端消息，全部附关联 ID。
   - spec 四场景浏览器级测试（live 模式整应用 + 假管理 API 替换 fetch，零真实网络）：创建接入方主流程（请求体精确断言、一次性 key 形态 `sk-seat-<32hex>.<43位>`、关闭后明文不可再得）、停用立即生效（PATCH `{status:'disabled'}`）、ops 只读（写操作隐藏、审计表说明）、凭证与密钥安全（见上）。
   - mock/live 共用页面组件：页面只认 `CallersActions` 抽象与页面类型，数据源由 `VITE_API_MODE` 决定；mock 错误抛同码 `AdminApiError`，两种模式提示一致。

### 遗留项（不阻塞归档）

1. **流量指标无数据源**：管理 API 不提供「今日请求」「429 / 401」指标，live 模式显示 `—` 占位不伪造数字；待台账相关 change 接线后补齐（types.ts 已预留字段）。
2. **真实服务联调未做**：本 change 的浏览器级测试全部 mock（不发真实网络请求）；live 模式对 seat-router 的真实联调属 add-platform-foundation 的 E6 范围，dev 冒烟工具已备（Vite 代理 `/admin/v1` → 127.0.0.1:3000，`SEAT_ROUTER_URL` 可覆盖）。
3. **contracts 统一出口混入服务端模块**（沿第一轮 WARNING）：barrel 导出 `session-keys.js`（node:crypto），console 用 vite alias 占位规避；子路径导出归 add-platform-contracts 补充改动。

## 第一轮（2026-12-22）摘要

- 验收门：typecheck 通过、`npm test` 35/35、build 通过、validate --strict valid。
- 结论：任务 15/16，Requirement 4/5；CRITICAL 1 项（Task 2.2 blocked 等外部依赖）、WARNING 1 项（contracts barrel）、SUGGESTION 1 项（实现未提交——已在 `fe6fc78`/`afddd49`/`b43266c` 落实）。
- 当时的逐项证据（页面覆盖、通用分页、mock/live 切换、凭证安全、D1–D7 遵循）仍然有效，第二轮未发现回归：security.test.tsx 与 contracts-align.test.ts 原样通过。

## 结论

无开放 Critical / Important；任务 16/16 全勾。满足归档条件。
