## Purpose

提供坐席平台管理控制台：九页终态界面、通用分页与深链、mock/live 数据切换，以及管理员凭证与密钥展示的安全边界。mock 先行，后端落地后逐页接线换真。

## ADDED Requirements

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

全部记录列表 SHALL 使用通用分页器，支持每页 5、10、20 与总数显示。策略参数、判定对照等固定参照表 MUST NOT 分页。

#### Scenario: 列表翻页

- **WHEN** 在任一记录列表切换每页 20 并翻到第二页
- **THEN** 数据按当前过滤条件重新分页，页码与总数正确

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
