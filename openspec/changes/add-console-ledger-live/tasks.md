## 1. 数据层与客户端

- [x] 1.1 定义数据集查询模型（DatasetQuery/DatasetResult）与各数据集行类型（AttemptRow 含 started 状态、聚合行、对账行），typecheck 通过
- [x] 1.2 实现 ledger-client.ts：base URL 取 VITE_LEDGER_API_BASE、复用管理 API 传输层（Bearer token、401 清凭证、403 降只读）、六数据集查询函数与线格式→行类型映射；单测覆盖 bigint 字符串、started 状态映射
- [x] 1.3 新增 LEDGER_ERROR_TEXT 本地文案表及与 services/seat-ledger/src/errors.ts 码表的双向比对测试，测试通过
- [x] 1.4 vite.config.ts 增加 /ledger/v1 代理（SEAT_LEDGER_URL，缺省 http://127.0.0.1:3100）、vite-env.d.ts 增补 VITE_LEDGER_API_BASE，vite build 通过

## 2. mock 基建

- [x] 2.1 改造台账页与请求监控页 fixtures：保留 contracts LedgerEvent 作为事件源（contracts-align.test.ts 继续通过），新增聚合与对账行 fixtures，按数据集注册 mock 加载器并在 fixtures 上模拟服务端筛选、排序、分页与 total
- [x] 2.2 实现 fakeLedgerApi 测试替身（替换全局 fetch、按台账线格式返回 JSON 与错误响应），live 客户端针对替身的单测通过

## 3. 台账页接线

- [x] 3.1 「上游请求台账」接数据集：时间范围真实筛选并新增「全部」默认项、通道筛选、接入方改 caller_id 精确输入、服务端分页；页面测试覆盖筛选与翻页
- [x] 3.2 「按模型」接 aggregate/models：占比按全部分组计算、「按接入方分布」块改数据源未提供空态、折美元列显示「—」；页面测试
- [x] 3.3 「按坐席身份」接 aggregate/identities：新增模型列、折美元/占周上限/在岗时长/退出原因四列显示「—」、浏览器内翻页；页面测试
- [x] 3.4 「坐席额度核对」两表按 report_type 分别取数（额度差异/聚合核对），「坐席额度系数」子视图改数据源未提供空态；页面测试

## 4. 请求监控页接线

- [x] 4.1 列表改一次尝试一行，状态筛选改全部/成功/失败/进行中四项由服务端执行、不显示计数，「实时流」改「刷新」按钮；页面测试覆盖筛选与刷新
- [x] 4.2 点击关联 ID 携带 correlation_id 重新查询，详情区展示该请求全部尝试、尝试数与最终结果；页面测试

## 5. 分页器与接线开关

- [x] 5.1 PaginatedTable 增加服务端分页受控形态：总数取服务端、翻页/改页长回调、页码窗口（当前页附近 + 首末页折叠）；单测通过
- [x] 5.2 live.ts 的 LIVE_READY_PAGES 增至 ['callers','ledger','requests']，更新 live.test.ts 与 App.test.tsx 断言，全量 vitest 通过

## 6. 验证门

- [x] 6.1 web/console typecheck、vitest 全量、vite build 三门全绿
- [x] 6.2 `npx openspec validate add-console-ledger-live --strict` 通过
