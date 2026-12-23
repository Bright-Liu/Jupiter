## Context

控制台现状：九页由 mock fixtures 驱动（`registerMock` 注册表，页面 import `./data.js` 自注册），live 模式仅接入方页接线（`LIVE_READY_PAGES = ['callers']`），其余八页抛 `BackendNotReadyError`。台账页与请求监控页当前在页面组件内做客户端过滤与分页，行类型直接用 contracts 的 `LedgerEvent`。

seat-ledger 已提供只读查询端点（attempts、aggregate/models、aggregate/identities、snapshots、reconciliation），线格式特征：bigint 列返回字符串、timestamptz 返回 ISO 字符串、attempts 的 `status` 含 `started`（contracts `LedgerEvent` 只有 success|failed）、分页响应 `{ items, total, page, page_size }`。台账 API 无 OpenAPI 契约，错误码（admin_auth_required、admin_role_denied、invalid_page_size、invalid_parameter、not_found、internal_error）是服务局部码，不在 contracts 错误码目录。

约束：本 change 只改 `web/console/`；seat-ledger 无 CORS，浏览器不能跨端口直连；控制台凭证与密钥安全、401 清凭证、403 降只读已在 add-admin-console 落地。

## Goals / Non-Goals

**Goals:**

- 页面组件不区分数据源：mock 与 live 走同一条「数据集查询」路径。
- 六个数据集接真实端点语义：筛选、分页、下钻由服务端执行。
- 台账 API 无数据源的块与列呈现诚实空态。

**Non-Goals:**

- 不改 seat-ledger、seat-router、contracts（含不为其补 OpenAPI）。
- 不做写端点接线、导出 CSV、自动刷新、按接入方聚合（见 proposal 遗留项）。

## Decisions

### D1 数据集取数模型：每张表一次显式查询

定义 `DatasetQuery`（筛选参数 + page + page_size）与 `DatasetResult<T>`（items + total + page + page_size）。页面持有各表的查询状态，把查询交给数据层执行；mock 模式在同一查询对象上于 fixtures 模拟服务端行为（过滤、排序、切片、total）。

- 备选：维持「页面一次取全量、组件内过滤分页」。否决：attempts 总量可达数万，客户端全量拉取不可行；且两种模式行为会分叉。
- 聚合端点不分页（aggregate/identities 返回全量 items）→ 该数据集 result 的 total 即 items.length，翻页在浏览器内完成，分页器形态不变。

### D2 行类型与 fixtures：contracts 事件仍是 mock 数据源，行类型放宽

新行类型 `AttemptRow`（status 含 started、字段来自台账投影）等按页面需要定义。mock fixtures 继续以 contracts `LedgerEvent` 定义（contracts-align.test.ts 继续校验），mock 加载器把事件映射为 `AttemptRow`；live 客户端把 JSON 线格式映射为同一 `AttemptRow`。聚合与对账数据集无 contracts 对应物，fixtures 直接按行类型定义。

- 备选：fixtures 直接用台账线格式。否决：丢失 contracts 对齐测试的价值，且 started 状态没有 contracts 表示。

### D3 台账客户端：复用管理 API 的传输层，文案表各自维护

`ledger-client.ts` 复用 admin-client 的请求传输（Bearer token、超时、错误分类 AdminApiError/AdminNetworkError/AdminProtocolError、401 清凭证、403 降只读），base URL 取 `VITE_LEDGER_API_BASE`（缺省同源相对路径）。错误文案新增 `LEDGER_ERROR_TEXT` 本地表（六个服务局部码），新增测试与 `services/seat-ledger/src/errors.ts` 的码表双向比对（仿 admin-errors.test.ts 对 yaml 的做法）。

- 备选：台账客户端独立一套错误类。否决：传输语义（401/403 处理）与管理面完全一致，重复实现只会漂移。

### D4 通用分页器：扩展而非另建

`PaginatedTable` 增加可选受控属性（page、total、onPageChange、onPageSizeChange）。传入时进入服务端分页形态：总数显示服务端值、翻页/改页长回调、页码窗口（当前页附近 + 首末页，超出折叠为省略号）；不传时行为不变。

- 备选：新建 ServerPaginatedTable 组件。否决：列定义、表格骨架完全重复。

### D5 块级空态组件

新增块级「数据源未提供」占位（标题 + 原因 + 为什么），与页面级 `NotReadyPlaceholder` 区分：页面级表示整页未接线（保持现状给未接线的七页），块级表示页面已接线但某表/某子视图无数据源。用于「按接入方分布」「坐席额度系数」及缺失列（缺失列直接显示「—」，不占块）。

### D6 dev 代理与环境变量

`vite.config.ts` 增加 `/ledger/v1` 代理 → `process.env.SEAT_LEDGER_URL ?? 'http://127.0.0.1:3100'`（与现有 `/admin/v1` → SEAT_ROUTER_URL 同法）。`vite-env.d.ts` 增补 `VITE_LEDGER_API_BASE`。生产要求反向代理把 `/ledger/v1` 与控制台置于同源（proposal Impact 已述）。

## Risks / Trade-offs

- [attempts 无 received_at 索引，深分页全表排序] → 控制台默认 page_size 20；遗留项已登记 seat-ledger 迁移范围。
- [mock 与 live 筛选语义漂移（如时间边界含头含尾不一致）] → 数据集查询对象单点定义；fakeLedgerApi 与 live 客户端共用同一查询参数构造函数；specs 的同构 scenario 有测试覆盖。
- [seat-ledger 与 seat-router token 不一致时，接入方页可用而台账页 401] → 401 清凭证行为统一；部署文档提示同组 token（proposal Impact）。
- [总行数大时页码渲染] → D4 页码窗口化。
- [contracts-align.test 依赖 fixtures 形态] → D2 保留 LedgerEvent 作为 mock 数据源，测试只改数据集注册相关断言。

## Migration Plan

纯 console 前端变更，无数据迁移。上线顺序：合并后随 console 部署；生产需先在反向代理配置 `/ledger/v1` 同源转发，未配置前 live 模式台账两页请求失败并显示错误态（不伪造数据）。回滚：`VITE_API_MODE=mock`。

## Open Questions

无。
