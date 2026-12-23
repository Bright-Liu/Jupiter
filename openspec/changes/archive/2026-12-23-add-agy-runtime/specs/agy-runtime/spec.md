## Purpose

在 Pod 内安全运行和回收多个隔离的官方 agy 身份实例，对外提供按身份执行回合、取消、健康与排空的能力，并输出可信的回合用量。

## ADDED Requirements

### Requirement: agy-shell 回合执行

agy-shell SHALL 提供 OpenAI 兼容的内部回合接口，将请求翻译为 ACP 会话调用并支持流式响应、非流式响应、取消与超时。接口 MUST 携带 correlation_id、attempt_id、identity_id 与 session_key，并把这些值写入台账事件与日志。

#### Scenario: 流式回合完成

- **WHEN** seat-agent 向 agy-shell 发起流式回合，fake-agy 返回多个分片与 usage
- **THEN** 调用方按顺序收到内容，结束事件包含 attempt_id、耗时与归一化用量

#### Scenario: 客户端断开

- **WHEN** 客户端在回合完成前断开
- **THEN** agy-shell 中止对应 ACP 回合、释放本地并发资源并发送结束事件，不继续向已断开连接写数据

#### Scenario: 输出开始后断流

- **WHEN** 部分内容已经输出后上游失败
- **THEN** 已生成内容保留，响应以可重试错误结束，本层不自动换身份重放

### Requirement: 会话同步与用量提取

agy-shell SHALL 复用已验证的会话同步与 MCP 桥实现。回合用量 MUST 取自 `session/prompt` 响应；`usage_update` 不得作为回合消耗入账。两代 input 口径 MUST 按 totalTokens 归一并保留原始用量。

#### Scenario: 上下文水位更新

- **WHEN** 回合中收到 `usage_update`
- **THEN** 它只更新上下文水位，不增加台账 token 消耗

#### Scenario: 缺少 usage

- **WHEN** 回合成功但上游未返回可解析 usage
- **THEN** 结束事件标记用量缺失与原因，不得填入零值冒充准确计量

### Requirement: 身份目录与 MCP 隔离

seat-agent SHALL 为每个身份分配独立状态目录，并通过 `--gemini-dir` 与 `--app-data-dir` 启动 agy，不修改全局 HOME。回环 MCP 桥 MUST 只监听 127.0.0.1，并校验每会话随机令牌与 URL 路径。

#### Scenario: 两身份并行

- **WHEN** 同一 Pod 内两个身份同时运行
- **THEN** 两边的会话状态与凭据目录互不读写，MCP 令牌不能跨会话使用

#### Scenario: 非回环 MCP 访问

- **WHEN** 非本机地址尝试访问 MCP 桥
- **THEN** 连接不可达或被拒绝，且错误不泄露令牌

### Requirement: 版本固定与启动校验

系统 MUST 使用固定版本和 SHA-256 的 agy 发布物，保存安装收据，并在身份启动前校验摘要。校验失败 MUST 拒绝启动该身份并产生告警指标；运行时自动更新 MUST 被禁用。

#### Scenario: 摘要不匹配

- **WHEN** agy 二进制摘要与安装收据不符
- **THEN** seat-agent 不启动该身份，健康状态为 unhealthy，日志只记录版本与摘要不匹配事实

### Requirement: seat-agent 生命周期

seat-agent SHALL 管理本 Pod 内身份实例的 starting、ready、busy、idle、unhealthy、draining、stopped 状态，提供健康聚合、空闲回收与强制停止接口。非回环管理接口 MUST 使用服务间认证。

#### Scenario: 进程异常退出

- **WHEN** 一个 ready 实例的 agy 进程意外退出
- **THEN** 实例转为 unhealthy，seat-agent 报告失败并按配置决定是否重启，不把该身份继续标为可派单

#### Scenario: 空闲回收

- **WHEN** 实例超过配置的空闲阈值且没有在途回合与未过期会话绑定
- **THEN** seat-agent 停止其 agy-shell 与 agy 子进程，释放进程资源并上报 stopped

#### Scenario: 未认证管理请求

- **WHEN** 无服务间凭证的请求访问非回环管理接口
- **THEN** 返回 401/403，不执行启动、停止或排空操作

### Requirement: 优雅排空

seat-agent SHALL 支持 Pod 或身份排空：停止接受新回合，等待在途回合结束。超过排空时限仍有活跃回合时 MUST 返回未完成身份与回合清单，不得强杀正在输出的进程。

#### Scenario: 排空时有在途回合

- **WHEN** 排空开始时某身份仍有流式回合
- **THEN** 该实例进入 draining 且不接新回合，回合结束后停止；超时则报告未完成项

### Requirement: 台账与可观测性

系统 SHALL 通过可替换的 LedgerSink 发出符合 contracts 的开始、结束与用量事件，并暴露进程启动失败、健康失败、回合耗时、取消、MCP 超时、用量缺失与 RSS 指标。日志 MUST NOT 包含凭据、完整令牌、提示词正文或 MCP 令牌。

#### Scenario: ledger 尚未接入

- **WHEN** 测试或早期部署未配置 ledger-client
- **THEN** 事件进入测试 sink 或日志 sink，服务仍可运行，指标标记台账未落库，不宣称已持久化
