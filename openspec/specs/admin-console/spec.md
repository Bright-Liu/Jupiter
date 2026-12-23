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

控制台 SHALL 通过环境变量切换 mock 与 live 数据源。mock 模式 MUST 用 fixtures 驱动全部九页。live 模式下，后端尚未接线的页面 MUST 展示明确的未就绪占位，MUST NOT 伪造成功数据。

#### Scenario: mock 全页可用

- **WHEN** 以 mock 模式启动控制台
- **THEN** 九页与全部子视图有数据、可翻页、可下钻

#### Scenario: 未就绪占位

- **WHEN** live 模式下打开后端未接线的页面
- **THEN** 展示未就绪占位与原因，不展示伪造数据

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
