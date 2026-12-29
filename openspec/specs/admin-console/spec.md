## Purpose

提供坐席平台管理控制台：九页终态界面、通用分页与深链、mock/live 数据切换，以及管理员凭证与密钥展示的安全边界。mock 先行，后端落地后逐页接线换真。

## Requirements

### Requirement: 页面覆盖

控制台 SHALL 提供与原型一致的九个页签：总览、坐席池、调度策略、容量与弹性、通道与模型、台账、请求监控、告警与熔断、接入方与 APIKey，并包含全部子视图（坐席池六子视图、台账五子视图、接入方三子视图）。控制台 MUST NOT 提供员工额度申请、审批、员工账单、部门月结或 New API 渠道管理功能。

#### Scenario: 深链直达

- **WHEN** 打开 `#tab=pool&view=reserve`
- **THEN** 坐席池页签激活且储备子视图可见，刷新后保持

#### Scenario: 子视图齐全

- **WHEN** 逐页核对页签与子视图清单
- **THEN** 九页与全部子视图均存在，无缺页

#### Scenario: 禁止项不出现

- **WHEN** 审查页面与路由清单
- **THEN** 不存在员工治理与 New API 渠道管理入口

### Requirement: 通用分页

全部记录列表 SHALL 使用通用分页器，支持每页 5、10、20 与总数显示。策略参数、判定对照等固定参照表 MUST NOT 分页。服务端分页列表的总数 MUST 取自服务端响应，翻页与修改每页条数 MUST 触发重新取数；页码按钮 SHALL 只显示当前页附近的页码与首末页（服务端总数可达数万，全部渲染会撑爆页面）。

#### Scenario: 列表翻页

- **WHEN** 在任一记录列表切换每页 20 并翻到第二页
- **THEN** 数据按当前过滤条件重新分页，页码与总数正确

#### Scenario: 服务端分页取数

- **WHEN** 在服务端分页列表翻到第二页
- **THEN** 分页器以服务端返回的总数渲染，页面向服务端请求第二页，页码只显示当前页附近页码与首末页

### Requirement: mock/live 数据切换

控制台 SHALL 通过环境变量切换 mock 与 live 数据源。mock 模式 MUST 用 fixtures 驱动全部九页。live 模式下，后端尚未接线的整页 MUST 展示明确的未就绪占位，MUST NOT 伪造成功数据。已部分接线的页面 SHALL 按块渲染：有端点的块走 live 投影，无端点的块显示块级「数据源未提供」占位或缺列「—」，MUST NOT 整页回退 mock 数据。服务端分页块 SHALL 经数据集式 loader 取数，mock loader MUST 在 fixtures 上模拟同一查询模型，页面组件 MUST NOT 区分数据源。

#### Scenario: mock 全页可用

- **WHEN** 以 mock 模式启动控制台
- **THEN** 九页与全部子视图有数据、可翻页、可下钻

#### Scenario: 未就绪占位

- **WHEN** live 模式下打开后端完全未接线的页面
- **THEN** 展示未就绪占位与原因，不展示伪造数据

#### Scenario: 部分接线按块占位

- **WHEN** live 模式打开已有部分端点的页面，且其中某块无数据源
- **THEN** 已接线块渲染真实投影，缺源块显示「数据源未提供」占位或缺列「—」，不回退该块的 mock 数据

#### Scenario: 数据集 mock 与 live 同构

- **WHEN** 对服务端分页块在 mock 与 live 下执行相同筛选与翻页
- **THEN** 页面组件以同一查询模型取数并呈现语义一致的行集与 total，组件代码不区分数据源

### Requirement: 凭证与密钥安全

管理员 token SHALL 只保存在内存，页面刷新后 MUST 要求重新输入，MUST NOT 写入 localStorage、sessionStorage 或 cookie。完整 APIKey 明文 MUST 只在创建或轮换后的一次性结果区域展示并提供复制，区域关闭后 MUST 无法再次查看。ops 角色 SHALL 隐藏或禁用全部写操作。

#### Scenario: 刷新后重新输入

- **WHEN** 已输入 token 后刷新页面
- **THEN** 控制台要求重新输入 token，存储中无 token 残留

#### Scenario: 一次性 key

- **WHEN** 管理员创建 key 并关闭结果区域
- **THEN** 明文不可再查看，页面无明文残留

#### Scenario: ops 只读

- **WHEN** ops 角色打开接入方页
- **THEN** 创建、轮换、停用、编辑操作隐藏或禁用

### Requirement: 接入方页接线

接入方与 APIKey 页 SHALL 支持调用 add-platform-foundation 管理 API 完成接入方列表查询、创建、编辑、启停与 key 创建、吊销。请求构造 MUST 依据 contracts 的管理 API 契约，错误提示 MUST 使用 contracts 错误码目录的语义。

#### Scenario: 创建接入方主流程

- **WHEN** 管理员在 live 模式完成创建接入方并生成 key
- **THEN** 列表出现新接入方，一次性区域展示完整 key

#### Scenario: 停用立即生效

- **WHEN** 管理员停用某接入方后该接入方发起请求
- **THEN** 请求被管理 API 侧拒绝，页面列表反映停用状态

### Requirement: 台账页接线

台账页 SHALL 在 live 模式下调用 seat-ledger 台账 API 取数：「上游请求台账」接尝试查询端点，时间范围、通道、接入方筛选与翻页 MUST 由服务端执行；「按模型」接模型聚合端点；「按坐席身份」接身份聚合端点，表格 MUST 含模型列；「坐席额度核对」的两张表 MUST 按报告类型分别查询。台账 API 没有对应数据源的块或列 MUST 展示「数据源未提供」占位或「—」，MUST NOT 伪造数据。台账 API 的错误码是服务局部码，错误提示 MUST 依据控制台本地台账文案表，文案表与 seat-ledger 错误码表 MUST 有测试比对保持一致。mock 模式 MUST 用同一查询模型在 fixtures 上模拟服务端筛选与分页，页面组件 MUST NOT 区分数据源。

#### Scenario: 上游请求台账服务端筛选

- **WHEN** 在 live 模式选择时间范围并翻到第二页
- **THEN** 页面携带时间范围与页码参数重新查询，表格显示对应窗口的记录

#### Scenario: 按坐席身份聚合

- **WHEN** live 模式打开按坐席身份子视图
- **THEN** 表格显示身份聚合行并含模型列，折美元、占周上限、在岗时长、退出原因四列显示「—」

#### Scenario: 无数据源块占位

- **WHEN** live 模式打开坐席额度系数子视图
- **THEN** 显示「数据源未提供」占位与原因，不渲染表格

#### Scenario: 额度核对按报告类型取数

- **WHEN** live 模式打开坐席额度核对子视图
- **THEN** 额度差异表与聚合核对表分别按各自报告类型查询并渲染

#### Scenario: mock 与 live 行为同构

- **WHEN** mock 模式下执行与 live 相同的筛选与翻页
- **THEN** 表格呈现相同的行集与总数，fixtures 模拟了服务端筛选与分页行为

#### Scenario: 台账 API 鉴权失败

- **WHEN** 台账 API 返回 401
- **THEN** 控制台清除凭证并要求重新输入，提示来自台账文案表

### Requirement: 请求监控页接线

请求监控页 SHALL 在 live 模式下从尝试查询端点取数：列表 MUST 一次尝试一行，状态筛选与翻页 MUST 由服务端执行，状态筛选项为全部、成功、失败、进行中四项且 MUST NOT 显示分类计数（台账 API 无分类计数数据源）；点击关联 ID MUST 携带 correlation_id 过滤重新查询并展示该请求的全部尝试与最终结果；「实时流」标识 MUST 改为手动「刷新」按钮（台账 API 无推送端点）。

#### Scenario: 服务端状态筛选

- **WHEN** live 模式选择「失败」并翻页
- **THEN** 查询携带失败状态与页码参数，列表只含失败尝试，无分类计数显示

#### Scenario: 关联 ID 下钻

- **WHEN** 点击某行的关联 ID
- **THEN** 页面以该关联 ID 重新查询并展示该请求的全部尝试、尝试数与最终结果

#### Scenario: 手动刷新

- **WHEN** 点击「刷新」按钮
- **THEN** 按当前筛选与页码重新查询并更新列表

### Requirement: 总览页 live 接线

总览页 SHALL 在 live 模式调用 `GET /admin/v1/capacity`、`/capacity/recommendations`、`/admin/v1/identities` 与 `GET /admin/v1/callers` 取数；运行形态与关键数字 MUST 只投影响应已有字段，`snapshot.data_quality` 的桩来源 MUST 原样展示。储备消耗预测 SHALL 接 recommendations 并带「估算 · 待 E4/E7 校准」标识，E4/E7 完成前 MUST NOT 呈现精确逐日预测；逐日覆盖格、逐 Pod 状态与内存、当日金额估算无端点时 MUST 显示「数据源未提供」或「—」，MUST NOT 用 fixtures 值冒充。

#### Scenario: 预测区显示估算标识

- **WHEN** live 模式打开总览页且 recommendations 返回建议条目
- **THEN** 预测区渲染建议内容与「估算 · 待 E4/E7 校准」标识，不渲染 mock 的精确逐日覆盖格

#### Scenario: 缺源块占位

- **WHEN** 某块没有对应端点（如 14 天储备序列、Pod 内存列）
- **THEN** 该块显示「数据源未提供」占位或缺列「—」，其余已就绪块照常渲染，不出现 fixtures 演示数字

#### Scenario: 桩数据质量注记

- **WHEN** capacity 快照的 data_quality 标注 queue 或 logins 为桩来源
- **THEN** 对应数字卡片显示桩数据或待校准角标，不呈现为已校准线上指标

### Requirement: 坐席池页 live 接线

坐席池页 SHALL 用 `GET /admin/v1/scheduling/state` 接在岗、冷却中、冻结三子视图，state 查询参数 MUST 取 contracts 七态枚举，分页 MUST 用 limit/offset 与服务端 total，翻页与改页长 MUST 重新取数；储备子视图接 `GET /admin/v1/identities`，日池子视图接台账身份聚合 daily 维度。状态展示名 MUST 取 `IDENTITY_STATE_LABELS`。端点缺失的槽位号、许可、预热、周用量、时长等列 MUST 显示「—」或块级占位；无后端动作端点的按钮 MUST 禁用并说明原因。

#### Scenario: 七态筛选与服务端分页

- **WHEN** 在在岗子视图选择「忙」并翻到第二页
- **THEN** 请求携带 `state=busy`、limit 与 offset，表格只渲染 busy 行，分页器总数取自服务端 total

#### Scenario: 空态

- **WHEN** 某筛选条件下服务端返回 total 为 0
- **THEN** 表格区显示空态文案与清除筛选入口，不渲染任何 mock 行

#### Scenario: 缺列显示占位

- **WHEN** scheduling/state 行没有 slot 等未提供字段
- **THEN** 对应单元格显示「—」，页面不编造槽位号、许可或预热信息

#### Scenario: 无端点动作禁用

- **WHEN** live 模式查看在岗行且某动作（如提前换、批量移入冷却）没有对应后端端点
- **THEN** 该按钮禁用并以 title 说明原因，点击不发出任何写请求

### Requirement: 调度策略页 live 接线

调度策略页 SHALL 接 `GET/PATCH /admin/v1/scheduling/policy`：live 展示 policy_data、version、updated_by、updated_at；派单理由列表 SHALL 接 `GET /admin/v1/scheduling/events` 并服务端分页。三叠加判据、两类 429、冷却规则、E3 决策等固定参照内容 SHALL 为页内常量且 mock/live 一致，MUST NOT 冒充服务端策略字段。仅白名单映射的 policy_data 键提供结构化编辑，其余键以只读 JSON 展示；ops 角色 MUST 禁用全部写控件。

#### Scenario: 读取策略与版本信息

- **WHEN** admin 在 live 模式打开策略页且服务端存在策略记录
- **THEN** 当前策略卡显示 policy_data 已知键、version、updated_by 与本地时区格式化的 updated_at，固定参照表完整可见

#### Scenario: admin 保存策略

- **WHEN** admin 编辑 policyData 为合法 JSON 对象并点击保存
- **THEN** 页面发出 `PATCH /admin/v1/scheduling/policy`，请求中保存按钮禁用，成功后以响应中的 version 与内容刷新

#### Scenario: ops 只读

- **WHEN** ops 角色打开策略页
- **THEN** 编辑与保存控件禁用或隐藏，页面不发出 PATCH 请求

#### Scenario: 服务端无策略

- **WHEN** policy 接口返回 `policy: null`
- **THEN** 当前策略区显示「未配置」空态而非报错，方法论文档参照表仍正常展示

### Requirement: 容量与弹性页 live 接线

容量与弹性页 SHALL 接 `GET /admin/v1/capacity`、`/capacity/recommendations`、`/capacity/drain`、`/capacity/events` 与 `PATCH /capacity/config`、`POST /capacity/drain`、`POST /capacity/pod-scale-events`。TTFT、缓存占比、重建率等快照未提供指标 MUST 显示「—」或块级占位。auto 模式在 E4/E7 完成前后端以 400 `invalid_capacity_params` 拒绝，前端 MUST 保持禁用并展示门控原因。排空提交 MUST 两段式确认；取消排空无后端端点，取消按钮 MUST 禁用；请求进行中触发按钮 MUST 禁用防止重复提交。

#### Scenario: 应用激活目标

- **WHEN** admin 输入合法激活目标并点击应用
- **THEN** 页面发出 PATCH capacity/config，请求中按钮禁用，成功后重新拉取配置与快照；非法值在前端拦截或展示服务端 400 原因

#### Scenario: auto 模式门控

- **WHEN** 查看调整模式分段控件
- **THEN** 「自动」按钮禁用并展示 E4/E7 校准未完成原因；即使绕过界面提交收到 auto 400，也展示服务端拒绝原因且不显示为已开启

#### Scenario: 排空两段式确认

- **WHEN** admin 点击某身份或 Pod 的排空按钮
- **THEN** 按钮先进入「确认排空」与「取消」待确认态，只有二次点击才 POST /capacity/drain，点取消或超时复位不发请求

#### Scenario: 取消排空禁用

- **WHEN** 排空列表中没有进行中的排空任务，或查看「取消排空」按钮
- **THEN** 取消按钮禁用，title 说明后端取消端点缺失及承接 change，点击不发请求

#### Scenario: 缺失指标不伪造

- **WHEN** 快照不含 TTFT、缓存占比或会话重建率
- **THEN** 对应卡片显示「—」或待 E7 校准占位，不显示 mock 数值

### Requirement: 告警与熔断页 live 接线

告警与熔断页 SHALL 只接已有数据源：熔断当前态由 `GET /admin/v1/scheduling/events` 的 `pool_breaked`、`channel_frozen`、`channel_restored` 三类事件重建，恢复操作接 `POST /admin/v1/scheduling/breakers/:scope/restore`；事件流接 `/scheduling/events` 服务端分页。403 四分类参照表保留为页内常量，本周次数无来源时显示「—」。Alertmanager/Prometheus 规则求值、通知区与 SLO 指标卡在 add-observability-stack 就绪前 MUST 显示「数据源未提供」占位，MUST NOT 渲染 mock 规则与指标冒充线上数据。

#### Scenario: 熔断态重建与恢复

- **WHEN** 最近事件为某 scope 的冻结事件且 admin 两段式确认恢复
- **THEN** 横幅显示该 scope 熔断信息，确认后 POST 对应 breakers restore，成功后重新拉取事件并显示恢复态

#### Scenario: 无熔断时恢复禁用

- **WHEN** 最近熔断事件为恢复事件或不存在熔断事件
- **THEN** 页面显示「无熔断」，恢复通道按钮禁用

#### Scenario: 规则与指标区占位

- **WHEN** live 模式打开告警规则区与可观测指标区
- **THEN** 两区显示「数据源未提供」占位并注明 add-observability-stack，mock 规则名与 mock SLO 数值不出现

#### Scenario: 事件流服务端分页

- **WHEN** 在事件流表翻到第二页
- **THEN** 请求携带 limit 与 offset，表格渲染该页事件，级别按 kind 映射且未知 kind 不丢行

### Requirement: 请求超时与卸载取消

共享传输层 SHALL 为管理面与台账面请求提供可配置超时（默认 15 秒），超时 MUST 转为可展示的中文错误并结束 loading，MUST NOT 无限 pending，也 MUST NOT 清除凭证或降级角色。页面取数 SHALL 在组件卸载时 abort 在途请求，卸载后 MUST NOT 写状态；外部 AbortSignal 与超时信号组合，调用方主动取消 MUST 静默处理。adapter 平面的裸 fetch 请求 SHALL 同步获得超时能力。

#### Scenario: 请求超时提示

- **WHEN** 服务端超过超时时间未响应
- **THEN** 页面结束加载态并显示请求超时、可重试的中文提示，内存 token 不被清除

#### Scenario: 卸载取消在途请求

- **WHEN** 请求未完成时切换到其他页签导致组件卸载
- **THEN** 在途 fetch 收到 abort 信号，旧组件不写状态，控制台无未捕获异常或 React 状态更新警告

### Requirement: 控制台内容安全策略

控制台 SHALL 经 nginx 响应头下发 Content-Security-Policy：`default-src 'self'`；`script-src 'self'`；`style-src 'self' 'unsafe-inline'`（React 内联 style 属性所需）；img-src 与 font-src 允许 `data:`；`connect-src 'self'` 覆盖三条同源反代；`object-src 'none'`；`base-uri 'self'`；`frame-ancestors 'none'`。脚本指令 MUST NOT 使用 `'unsafe-inline'`；若 Vite 产物含内联脚本，SHALL 以其 sha256 哈希或 nginx nonce 显式放行。CSP MUST NOT 以会破坏 Vite dev HMR 的 meta 标签方式实现。

#### Scenario: 部署响应头生效

- **WHEN** 经 nginx 打开控制台并检查文档响应头
- **THEN** 响应含规定的 Content-Security-Policy，九页切换与 /admin/v1、/ledger/v1、/adapter 同源请求不被阻断

#### Scenario: 构建产物不被 CSP 破坏

- **WHEN** 执行控制台构建并在 nginx 或 preview 容器中打开页面
- **THEN** 入口脚本与样式正常执行，浏览器控制台无 CSP 违规导致的白屏或功能失效；若存在内联脚本则哈希或 nonce 已在策略中放行

### Requirement: 时间显示本地化

控制台全部时刻展示 SHALL 经统一时间格式化工具按浏览器本地时区渲染，MUST NOT 直接切片 ISO 字符串显示 UTC；LedgerPage 与 RequestsPage 中的 `iso.slice(11,19)` MUST 移除。时间单元格 SHALL 以 title 保留原始 ISO 字符串供核对。工具 SHALL 支持注入 timeZone 以支持确定性单测，并提供日内时钟与日期时间两种格式；既有时间断言 MUST 改为时区无关写法。

#### Scenario: UTC 时刻转为浏览器本地时间

- **WHEN** 浏览器时区为 Asia/Shanghai 且某行时间为 `14:02:11Z`
- **THEN** 时间单元格显示本地时间 `22:02:11`，鼠标悬停 title 为原始 ISO 字符串

#### Scenario: 固定时区单测

- **WHEN** 时间工具单测传入固定 timeZone（UTC、Asia/Shanghai、America/Los_Angeles）
- **THEN** 输出与对应偏移的预期字符串一致，测试结果不依赖运行机器的系统时区

### Requirement: 危险操作禁用与防重复提交

PoolPage、CapacityPage、AlertsPage 的写操作按钮 SHALL 按角色、数据状态、请求 pending 三态禁用：ops 角色禁用全部写；无后端端点支撑的动作禁用；无活跃排空或熔断时取消与恢复禁用；请求进行中触发按钮 disabled 防止重复提交。两段式确认 SHALL 复用 KeyTables 吊销确认模式：首次点击进入待确认态，二次点击才执行，超时或取消后复位。禁用原因 SHALL 以 title 或可见说明表达。

#### Scenario: 请求进行中防重复提交

- **WHEN** admin 点击写操作按钮且对应请求尚未返回时连续点击
- **THEN** 按钮处于 disabled 状态，网络面板中该写请求只发出一次

#### Scenario: ops 角色全部写禁用

- **WHEN** ops 角色打开坐席池、容量与告警三页
- **THEN** 所有写按钮禁用或不渲染，操作过程中没有任何 POST/PATCH/DELETE 请求发出

#### Scenario: 状态驱动的禁用

- **WHEN** 当前没有活跃熔断或活跃排空任务
- **THEN** 恢复通道与取消排空按钮禁用，并可通过 title 读到禁用原因

### Requirement: mock/live 投影同构与比对

五页改造 SHALL 遵循既有数据集同构模型：页面组件只依赖统一行类型与查询状态，mock loader 在 fixtures 上模拟同样的筛选、分页、total 与空态，live loader 调真实端点，缺源块使用 MissingDataSource 占位。每个新增 live 投影 MUST 有投影测试：testing/fakeAdminApi.ts MUST 补 scheduling/capacity 假端点且假 DTO 与路由白名单逐字段对齐；fakeLedgerApi、fakeAdapterApi 与真实投影的覆盖缺口 MUST 补齐。mock 中的时间先后比较 SHALL 使用 Date.parse 数值比较，MUST NOT 用字符串字典序比较时刻。

#### Scenario: 相同操作下 mock 与 live 行为同构

- **WHEN** 在 mock 模式与 fake live 模式执行相同的筛选、翻页与改页长序列
- **THEN** 两者呈现相同语义的行集合、total 与空态，差异只允许来自刻意不同的种子值

#### Scenario: 投影字段对齐与守卫

- **WHEN** 运行五页投影测试与 contracts-align 测试
- **THEN** 每个 live mapper 对假 DTO 投影成功，缺失必填字段或越界状态枚举被响应守卫拒绝并抛出契约错误

#### Scenario: 五页 live 测试无真实网络

- **WHEN** 运行新增的五页 *.live.test.tsx
- **THEN** 全部请求由 fakeAdminApi/fakeLedgerApi/fakeAdapterApi 接管，测试过程不访问真实网络或后端端口
