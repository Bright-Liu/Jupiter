## Context

POC 03（`pocs/03-agy-shell/`）已从 dsh-agy-native `a93fb2b` 移入 acp-client、mcp-bridge、session-sync、worker-pool 等 vendor 模块，并有 OpenAI 翻译、熔断与 fake-agy 离线测试。其 10 项断言通过，但 HTTP 层与单进程配置是 POC 形态。

生产设计篇 §4、§6.2、§7.1 要求：每个池身份一个 agy 进程，Pod 固定承载槽位；身份目录隔离；agy 版本钉死；seat-agent 管理进程生命周期；seat-router 只按身份调用，不直接管理子进程。

## Goals / Non-Goals

**Goals:**

- 一个 Pod 可运行多个互相隔离的 agy-shell/agy 身份实例。
- 回合可流式执行、取消、超时，并正确释放本地资源。
- 进程异常、健康失败与排空可被 seat-router 感知。
- 用量按回合提取并归一化，未取得时明确标记缺失。

**Non-Goals:**

- 不决定派给哪个身份，不维护全局粘滞与冷却状态。
- 不实现跨 Pod 身份漂移的调度；本 change 只配合排空。
- 不实现 agy 自动登录与凭据签发。

## Decisions

### D1: 组件边界

- `agy-shell`：随身份实例运行，监听 Pod 内回环地址或 Unix socket，提供 OpenAI 风格的回合接口；管理一个 agy ACP 子进程、会话同步与 MCP 桥。
- `seat-agent`：每个 Pod 一个，监听内网管理地址；负责分配身份目录、启动/停止对应 agy-shell、健康聚合、空闲回收与排空。
- seat-router → seat-agent：按 `identity_id` 发起回合与取消，查询实例状态；seat-agent → agy-shell：本地调用。

内部接口使用 JSON over HTTP，请求携带 `correlation_id`、`attempt_id`、`session_key`、`identity_id` 与模型。服务间认证使用部署环境注入的共享服务令牌或 mTLS，具体由 SRE 部署层选择；无认证不得监听非回环地址。

### D2: 身份隔离

每个身份使用独立根目录，启动官方 agy 时传 `--gemini-dir <root>/gemini` 与 `--app-data-dir <root>/app-data`，不改写全局 HOME。MCP 桥只绑定 127.0.0.1 随机端口，每会话生成随机令牌并校验 URL 路径。身份根目录权限限定为服务运行用户。

### D3: 版本与供应链

镜像构建或启动准备阶段下载固定版本与 SHA-256 的 agy，保存安装收据（版本、摘要、安装时间）。启动时校验摘要，不匹配则拒绝启动该身份。禁用自动更新；`AGY_CLI_DISABLE_AUTO_UPDATE` 作为待 E1 验证的辅助开关，不作为唯一防线，因为其读取路径尚未核实。

### D4: 会话与用量

回合开始时建立或恢复 ACP 会话。`session/prompt` 响应中的 usage 作为回合账面来源；`usage_update` 只表示上下文水位，不入账。对 input 是否包含缓存读的两代差异按 totalTokens 枚举归一，保留原始字段与归一化版本。

流式输出开始后发生上游断流，保留已生成内容并返回可重试错误；本层不自动换身份重放。取消与客户端断开必须中止 ACP 回合、释放并发占用并结束 attempt。

### D5: 生命周期与排空

实例状态：`starting`、`ready`、`busy`、`idle`、`unhealthy`、`draining`、`stopped`。空闲 15–30 分钟可回收，阈值可配置。

排空时 seat-agent 停止接受新回合，等待在途回合结束；超过排空时限返回未完成清单，不强杀仍在输出的进程。Pod 内身份目录是否保留由凭据卷策略决定，本 change 不删除外部凭据。

### D6: 台账与指标

运行时通过 `LedgerSink` 发出开始、结束与用量事件；默认实现为日志/队列适配，`ledger-client` 可用后替换。测试用 fake sink 验证事件字段，不要求 ledger 服务在 Wave 1 同时就绪。指标遵循 contracts，至少包含进程启动失败、健康失败、回合耗时、取消、MCP 超时与用量缺失。

### D7: 测试分层

- fake-agy 离线测试：协议翻译、会话同步、取消、断流、usage 归一、MCP 鉴权。
- 进程测试：真实子进程与临时身份目录，验证隔离、回收、排空与异常退出。
- 容器测试：Linux 下启动与版本校验；官方二进制实弹调用单列外部验收，不以 fake 结果替代。

## Risks / Trade-offs

- agy 的 ACP 行为随版本变化：钉版本加契约回归，升级前跑完整离线与金丝雀。
- 每身份一个进程带来内存开销：槽位容量由实测决定，seat-agent 暴露 RSS 与进程数供 capacity 使用。
- `--gemini-dir`、`--app-data-dir` 的实际隔离效果需 E1 在 Linux 复核；未验证前不得宣称跨身份完全隔离。
- 官方二进制的网络行为不可由平台控制：只记录结果，不修改其出网与认证实现。

## Open Questions

- 批量登入首选远程授权 URL 还是回贴，待 E1；不改变本 change 的进程与目录接口。
