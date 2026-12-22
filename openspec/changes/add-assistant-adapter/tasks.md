## 1. 协议核心（可与准入解耦并行）

- [ ] 1.1 创建 `services/assistant-adapter/` 工程与分层目录，接入 contracts，预期 typecheck、空测试与配置校验通过，缺失必需环境变量时启动失败且不泄露秘密。
- [ ] 1.2 实现 OpenAI 请求到 v1 streamAssist 的转换（`query.text`、模型与会话参数白名单），预期单元测试覆盖普通文本、多消息、流式选项与不支持参数的明确拒绝。
- [ ] 1.3 实现上游 HTTP 客户端、Bearer 凭证提供与 `X-Goog-User-Project`，预期请求头测试通过且错误不回显令牌；实弹 Node 探测单列为外部验证。
- [ ] 1.4 实现 SSE/JSON 响应解析与 OpenAI 分片转换，预期正常流、非流式 JSON、空响应、异常 JSON 和 HTML 错误页夹具测试通过。
- [ ] 1.5 实现稳定会话键，预期显式会话 ID、规范化摘要、caller 隔离与冗余字段不敏感测试通过，且不保存提示词正文。

## 2. 执行、取消与计量

- [ ] 2.1 定义 IdentitySelector 端口、IdentityLease 与 single-identity 实现，预期 fake selector 测试覆盖选择、释放、无身份与释放幂等。
- [ ] 2.2 实现取消、客户端断开、输出前有限重试与输出后禁止重放，预期取消和断流测试验证上游 abort、attempt 结束与不重放。
- [ ] 2.3 实现通道一 LedgerSink、query_count=1 事件与指标，预期成功、失败、重试各产生正确 attempt，token 字段不被伪造。
- [ ] 2.4 实现日志与错误响应脱敏，预期 Authorization、Bearer、完整 key、提示词正文和堆栈泄露断言通过。

## 3. 准入集成（依赖 foundation）

- [ ] 3.1 等 add-platform-foundation Task 5–8 完成后，将 seat-router 的 APIKey 鉴权、模型授权、可信代理 IP、RPM、并发租约、correlation 与错误响应抽为共享 workspace 包，预期 seat-router 全量测试回归通过；此任务修改 seat-router，必须与 foundation 串行合并。
- [ ] 3.2 在 assistant-adapter 装配共享准入链并保持「关联 ID → 鉴权 → IP → 模型授权 → RPM → 并发 → 上游」顺序，预期未授权、超限与依赖故障均在调用 Google 前被拒绝。
- [ ] 3.3 实现 `/v1/models`、`/health/live`、`/health/ready`、`/metrics` 与优雅关闭，预期 Redis/PG 故障时 fail closed 且 ready 正确变化。

## 4. 联调与验收

- [ ] 4.1 使用 fake upstream 与真实 Redis/PostgreSQL 跑集成测试，预期覆盖 401、403、429、503、取消、断流与多副本 RPM/并发共享。
- [ ] 4.2 执行一次最小真实 streamAssist 查询并记录身份、项目、消耗和关联 ID，预期成功或失败均有证据；该步骤消耗真实额度，未经用户确认不执行 E8 式连发实验。
- [ ] 4.3 为控制台通道与模型页增加 assistant-adapter 健康、模型与版本信息 live 适配，预期未就绪显示占位。
- [ ] 4.4 运行 typecheck、单元/集成测试、`openspec validate add-assistant-adapter --strict`，预期全部通过并建立场景追踪；README 写明单身份限制、回滚与外部验收状态。
