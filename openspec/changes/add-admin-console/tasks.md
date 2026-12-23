## 1. 骨架与共享件

- [x] 1.1 创建 `web/console/` Vite + React + TypeScript 工程（Vitest + @testing-library/react），实现九页签布局与手写 hash 路由（含子视图参数），预期 console 工程 typecheck 与空测试通过，九个空页签可切换且 `#tab=pool&view=reserve` 深链直达、刷新保持。
- [x] 1.2 实现通用分页器组件与列表约定（每页 5/10/20、总数、受控过滤），预期组件测试覆盖翻页、改页长、边界页与空态。
- [x] 1.3 实现 api/ 数据层：每页数据接口定义、mock 实现（fixtures + 模拟分页过滤）、`VITE_API_MODE` 切换，预期 mock 模式九页占位数据可渲染，fixtures 类型对齐 contracts。
- [x] 1.4 实现 live 适配层与未就绪占位组件，预期 live 模式下未接线页面显示占位与原因、不伪造成功数据。

## 2. 页面（每任务一个 pages 子目录，可并行派发）

- [x] 2.1 接入方与 APIKey 页三子视图（mock）：接入方列表、创建编辑与模型授权、RPM/并发、启停；创建轮换 key 一次性结果区域与复制；New API 接入说明（渠道配置、上游调用示例、错误与关联约定）。
- [ ] 2.2 接入方页 live 接线（依赖 add-platform-foundation 管理 API 就绪，未就绪时标 blocked）：token 内存保存与刷新重输、ops 403 降级只读、错误提示按 contracts 错误码目录、创建 caller 并生成 key 主流程浏览器测试。
  - **blocked（2026-12-22）**：add-platform-foundation 的管理 API（其 SDD Task 4 管理员认证与管理 API）代码已落（f061da2）但未完成独立评审、contracts 2.6 管理 API OpenAPI 未解封；live 适配层（src/api/live.ts）已预留 NOT_READY_REASONS 与 BackendNotReadyError，foundation 管理 API 验收后接线。
- [x] 2.3 坐席池页六子视图：在岗、日池、储备、冷却、冻结、生命周期（按身份聚合）。
- [x] 2.4 调度策略页：当前策略卡、两通道统一规划、三叠加判据、两类 429、冷却截止、试点结论联动、派单理由。
- [x] 2.5 容量与弹性页：容量控制卡、当前压力与 SLA、日池活跃集合、调整判定表。
- [x] 2.6 通道与模型页：系统拓扑、两条通道状态卡、模型清单（New API 渠道视图）。
- [x] 2.7 台账页五子视图：上游请求台账、按模型分布、按身份聚合、坐席额度核对、折算系数。
- [x] 2.8 请求监控页：请求级明细、详情下钻（载荷脱敏展示）。
- [x] 2.9 告警与熔断页和总览页：当前熔断状态、403 四分类、告警规则、事件流、可观测指标；总览运行形态、关键数字、储备消耗预测聚合。

## 3. 安全边界与验证

- [x] 3.1 核查禁止项：页面与路由清单不含员工额度申请、审批、员工账单、部门月结、New API 渠道管理，预期 grep 断言测试通过。
- [x] 3.2 核查凭证安全：全部存储 API 调用点不含 token 或 key 明文写入 localStorage、sessionStorage、cookie，一次性 key 区域关闭后无明文残留，预期测试断言通过。
- [x] 3.3 运行 console 范围 `npm run typecheck`、`npm test`、`npm run build` 与 `openspec validate add-admin-console --strict`，预期全部通过。
