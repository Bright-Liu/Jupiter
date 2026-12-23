## Why

通道二需要在每个 Pod 内安全地拉起和回收多个官方 `agy` 进程。POC 03 已验证 ACP 客户端、会话同步、MCP 桥、用量提取与 OpenAI 翻译等离线模块，但只有单坐席 HTTP 壳，没有身份隔离、进程生命周期、版本锁定、Pod 级 agent 与生产健康检查。

本 change 交付 `agy-shell` 与 `seat-agent` 两个执行层服务，使 seat-router 后续可以按池身份派发回合，而不必关心 ACP 子进程与本地目录。

## What Changes

- 将 POC 03 已验证的四个协议模块迁入 `services/agy-shell/`，补齐生产 HTTP 服务、配置、错误映射、会话同步与用量输出。
- 新增 `services/seat-agent/`：每个 Pod 一个，负责一批池身份的登入后目录、进程拉起、健康检查、空闲回收、排空与清理。
- 使用 `--gemini-dir` 与 `--app-data-dir` 做身份隔离，不依赖修改 HOME；每身份独立状态目录与凭据卷。
- 固定 agy 版本并校验安装包 SHA-256，禁止运行时自动升级；记录版本与校验结果。
- 定义 seat-router 到 seat-agent、seat-agent 到 agy-shell 的内部接口；路由决策不属于本 change。
- 发出符合 contracts 的台账事件与运行指标；ledger 写入端未就绪时使用可替换 sink，不伪造已落账结果。
- 为控制台通道与模型页提供两个通道执行层的健康和版本信息接线。

不在本 change 内：

- 身份选择、会话粘滞、RPM/并发准入、冷却与熔断策略（归 add-seat-pool-scheduling 与 foundation）。
- 官方 `agy` 二进制本身的源码修改；只使用未修改的官方发布物。
- 批量登录流程的最终交互选型；E1 验证远程授权 URL 后再定，不影响进程管理接口。
- Pod 副本扩缩容与 `active_target` 决策（归 add-capacity-control）。

## Capabilities

### New Capabilities

- `agy-runtime`: agy-shell 的协议执行与用量提取、seat-agent 的身份隔离和进程生命周期、版本供应链、内部接口、健康与排空。

### Modified Capabilities

无。

## Impact

- 新增 `services/agy-shell/`、`services/seat-agent/`；不修改 seat-router，可与 ledger、assistant-adapter、console 并行。
- 复用 POC 03 `src/vendor/` 中源自 dsh-agy-native `a93fb2b` 的模块，保留来源与许可证说明。
- 依赖 contracts 的台账事件、关联 ID、错误码与指标命名；内部接口契约在本 change design 中冻结，供 scheduling 消费。
- 运行需要官方 agy 二进制与 Linux 容器基线；真实 Google 调用属于 E1/E2 类外部验收，缺失时以 fake-agy 与集成测试验证，不冒充实弹结论。
