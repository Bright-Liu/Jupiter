# 额度消耗验证方法论

回答一个问题：怎么证明一笔调用消耗了哪个额度。机制结论在知识库，本文是操作方法。

## 三层证据法

1. **链路证据**：确认出网主体与端点。
   - GE 侧：请求带 ADC 凭据发往 `discoveryengine.googleapis.com`。
   - Antigravity 侧：进程树确认只有官方 `agy` 二进制出网（`agy acp --stdio`）。
2. **业务证据**：调用返回内容。
   - `streamAssist` 返回坐席回复分片（含 `thought: true` 思考分片）。
   - ACP 返回 JSON-RPC 消息与精确验证令牌。
3. **计量证据**：第三方计量面。
   - New API 渠道日志按次计数（POC 01）。
   - ACP `TokenUsage` 拆分统计（POC 02）。

三层证据齐了才说「该额度验证走通」。

## 风控观测口径

- 收到不带 `Retry-After` 的 429：疑似指纹拦截（假 429），停止重试并记录。
- 收到 403 TOS_VIOLATION：风控已升级，立刻停用该通道并复盘发包方式。
- dsh-agy-native 内置上游 429/403 第 1 次即刻熔断，阻断 `agy` 内置 8 次重试风暴；自建通道应对齐该行为。

## 证据留存规范

- `evidence/` 只收脱敏摘要：时间戳、端点、调用计数、返回结构说明。
- 不收凭据、token、原始日志；原始数据留在本地 `evidence-raw/`（已 gitignore）。
