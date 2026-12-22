## Purpose

为接入控制提供可部署、可审计、可排障的基础运行能力，包括独立数据模型、管理 API、最小管理界面、健康检查和配置约束，同时避免复制 New API 的员工治理功能。

## ADDED Requirements

### Requirement: 独立数据模型与迁移

系统 SHALL 使用 PostgreSQL 保存接入方、APIKey 元数据、模型授权、限额配置和管理审计。系统 MUST 使用独立数据库或 schema，MUST NOT 读写 New API 的 `users`、`tokens`、`logs`、`channels` 等表。

所有表结构变更 MUST 通过可重复执行的版本化迁移完成。服务启动时 MUST 能识别当前迁移版本，不得依赖手工建表。

#### Scenario: 全新环境初始化

- **WHEN** 在空数据库执行迁移并启动服务
- **THEN** 所有必需表、索引与约束创建成功，服务报告数据库就绪

#### Scenario: 重复执行迁移

- **WHEN** 已完成迁移的环境再次执行迁移命令
- **THEN** 已应用的迁移不会重复执行，数据库结构保持不变

#### Scenario: 与 New API 共用实例

- **WHEN** 平台与 New API 连接同一个 PostgreSQL 实例
- **THEN** 平台只访问自己的数据库或 schema，不查询、修改或依赖 New API 表结构

### Requirement: 管理员鉴权与角色

管理 API MUST 使用独立管理员凭证。系统至少区分 `admin` 与 `ops` 两种角色：`admin` 可以修改接入方、key 和限额，`ops` 只能读取运行状态与接入方信息。

管理员凭证 MUST NOT 是接入方 APIKey，也 MUST NOT 接受 New API 员工令牌作为管理员凭证。

#### Scenario: 管理员修改配置

- **WHEN** `admin` 携带有效管理员凭证提交接入方限额变更
- **THEN** 系统允许修改并记录审计

#### Scenario: 运维只读

- **WHEN** `ops` 尝试创建 APIKey 或停用接入方
- **THEN** 系统返回 403，且不产生配置变更

#### Scenario: 使用接入方 key 访问管理 API

- **WHEN** 调用方使用某个 New API 的接入方 APIKey 请求管理 API
- **THEN** 系统拒绝访问，不能因此获得管理员权限

### Requirement: 接入方管理 API

系统 SHALL 提供管理 API，用于：

- 列出与查询接入方；
- 创建接入方并配置负责人、模型授权、RPM、并发和来源网段；
- 修改非密钥配置与启停状态；
- 创建、列出和吊销 APIKey；
- 查看 key 前缀、状态、最近使用时间与过期时间。

管理 API MUST NOT 提供再次读取完整 APIKey 的响应。删除接入方在一期 MUST 使用停用，不提供物理删除，以保留审计关联。

#### Scenario: 修改限额

- **WHEN** 管理员把某接入方 RPM 从 600 改为 300
- **THEN** 新准入请求使用新限额，已有在途回合不被中断，审计记录包含修改前后的值

#### Scenario: 查询 key 列表

- **WHEN** 管理员查询某接入方的 APIKey
- **THEN** 响应只包含 key 标识、前缀、状态、创建时间、过期时间和最近使用时间，不包含完整密钥或哈希

#### Scenario: 物理删除被拒绝

- **WHEN** 管理员请求删除一个已有审计记录的接入方
- **THEN** 系统不执行物理删除，并提示使用停用操作

### Requirement: 最小接入方管理界面

系统 SHALL 提供与现有原型「接入方与 APIKey」页一致的最小管理界面，包含接入方列表、状态、模型范围、RPM/并发、最近使用、创建、编辑、停用和密钥轮换指引。

完整 APIKey 明文 MUST 只在创建或轮换后的一次性结果区域展示，并提供复制操作。页面 MUST NOT 在 localStorage 持久化管理员凭证或完整 APIKey。

#### Scenario: 创建接入方并生成 key

- **WHEN** 管理员在页面填写接入方信息并确认生成 key
- **THEN** 页面显示一次完整 key，并提示关闭结果区域后无法再次查看

#### Scenario: 运维只读模式

- **WHEN** `ops` 打开管理界面
- **THEN** 页面展示接入方与运行信息，但隐藏或禁用创建、轮换、停用和编辑操作

#### Scenario: 页面不展示员工治理

- **WHEN** 管理员打开坐席平台管理界面
- **THEN** 页面不提供员工额度申请、审批、员工账单、部门月结或 New API 渠道管理功能

### Requirement: 管理操作审计

系统 SHALL 记录配置变更与密钥操作审计。每条审计 MUST 包含操作者、角色、动作、目标接入方、相关 key 标识、时间、来源 IP、关联 ID 和变更前后的非敏感字段。

审计 MUST NOT 记录完整 APIKey、APIKey 哈希、管理员凭证或请求正文。审计记录一期只追加，不提供修改与删除 API。

#### Scenario: 轮换密钥

- **WHEN** 管理员创建第二把 key 并吊销旧 key
- **THEN** 审计分别记录创建与吊销动作、key 标识和操作者，不记录密钥明文或哈希

#### Scenario: 修改模型授权

- **WHEN** 管理员给接入方增加一个模型族
- **THEN** 审计记录变更前后的模型授权列表、操作者与时间

### Requirement: 健康检查与就绪状态

系统 SHALL 提供不需要接入方 APIKey 的存活检查与就绪检查。

存活检查只表示进程可响应。就绪检查 MUST 验证 PostgreSQL 与 Redis 可用；任一必需依赖不可用时，就绪检查返回 503，且响应不包含连接串、密码或内部堆栈。

#### Scenario: 进程存活但依赖故障

- **WHEN** 服务进程正常运行，但 Redis 不可达
- **THEN** 存活检查返回 200，就绪检查返回 503，编排平台据此停止接收新实例流量

#### Scenario: 依赖恢复

- **WHEN** PostgreSQL 与 Redis 恢复且检查通过
- **THEN** 就绪检查返回 200，不需要重启服务

### Requirement: 可观测与敏感信息保护

系统 SHALL 输出结构化日志和基础指标，至少包含 `caller_id`、关联 ID、路由、状态码、拒绝原因、延迟与并发占用。

日志与指标 MUST NOT 包含完整 APIKey、Authorization 头、管理员凭证、New API 员工令牌或提示词正文。

#### Scenario: 鉴权失败日志

- **WHEN** 一个请求因无效 APIKey 被拒绝
- **THEN** 日志记录关联 ID、来源 IP、失败原因与时间，但不记录 Authorization 头或完整 key

#### Scenario: 按接入方查看拒绝指标

- **WHEN** 运维查询某时间窗的限流指标
- **THEN** 可以按 `caller_id` 查看 401、403、429 和 503 数量，不需要读取 New API 数据库

### Requirement: 配置与启动安全

系统 MUST 通过环境变量或部署平台密钥系统加载数据库连接、Redis 地址、管理员凭证和可信代理网段。启动时 MUST 校验必需配置；缺失关键配置时 MUST 拒绝启动并给出不含秘密值的错误。

系统 MUST 在启动时执行迁移检查，但不自动执行破坏性删除或回滚。

#### Scenario: 缺少管理员凭证

- **WHEN** 启动环境未配置任何管理员凭证
- **THEN** 服务拒绝启动，错误消息指出缺失的配置项名称，不输出任何密钥值

#### Scenario: 非可信代理的转发头

- **WHEN** 请求来自不在可信代理列表中的地址，并携带 `X-Forwarded-For`
- **THEN** 应用忽略该头，不据此改变来源 IP 判定
