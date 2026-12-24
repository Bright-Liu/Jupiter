## Context

E5 已确认：v1 与 v1alpha 最小请求均可正常回复；`assistSkippingMode` 仅 v1alpha 接受；v1 请求 payload 是 `query.text`。POC 01 验证了 New API 自定义渠道对接，workbuddy 加固提供四项必须吸收的缺陷修复：无头 401、硬编码 Key、非流式 JSON 容错、会话哈希只取稳定字段。

生产设计篇 §6.4 要求：所有入站请求校验 caller、模型与限流；断流保留已生成内容且不换身份重放；通道一按查询次数计量；身份默认是少量持证用户，SA 路线待多席位验证。

## Goals / Non-Goals

**Goals:**

- 对 New API 提供稳定的 OpenAI 兼容入口。
- 协议层可脱离真实 Google 与调度器独立测试。
- 会话粘滞键稳定，凭证与项目头正确，查询次数可入账。
- 身份选择与协议执行解耦，后续接入日池调度不改翻译层。

**Non-Goals:**

- 不实现完整日池轮换与均衡出票。
- 不实现图像、视频等其他 Google 产品端点。
- 不做员工侧计量与账单。

## Decisions

### D1: 分层与目录

```
services/assistant-adapter/src/
  protocol/      # OpenAI 请求/响应与 streamAssist 互译
  upstream/      # HTTP 客户端、凭证、X-Goog-User-Project、错误分类
  session/       # 稳定会话键与 ACP/GE session 标识映射
  identity/      # IdentitySelector 端口与 single-identity 实现
  admission/     # 接入 foundation 共享包后的装配
  ledger/        # LedgerSink 与通道一事件
  server/        # Fastify 路由、健康与指标
```

`protocol/`、`upstream/` 的请求构造可在没有 seat-router 共享包时先行开发与测试。

### D2: 上游请求

- 端点使用 Discovery Engine `streamAssist` v1，区域与 engine 按部署配置。
- 请求体使用 `query.text`；不发送 v1alpha 专属跳过字段。
- 每个上游请求带 Bearer 令牌与 `X-Goog-User-Project`，避免 quota project 错误。
- 流式读取按 SSE/JSON 行解析；非流式响应、空响应、异常 JSON 与 HTML 错误页都必须转为明确错误，不把解析异常堆栈返回给调用方。
- HTTP 客户端使用 Python 还是 Node？生产服务定为 Node 22 + TypeScript；本机已知 curl 对 Google POST 有链路指纹问题，但服务运行环境不能用该本机现象替代 Node 验证。实施时先用 Node 做一次最小实弹探测；若运行环境复现链路问题，记录证据并调整网络栈，不直接改用未纳入服务的 Python 实现。

### D3: 会话键

粘滞键优先级：

1. New API/调用方提供的稳定会话标识（经白名单字段提取）。
2. 系统提示与首条用户消息的规范化摘要，加 caller/租户维度。

不得对完整消息数组、消息顺序中的冗余字段或易变元数据做哈希。会话键只用于选择身份与关联日志，不保存提示词正文。

### D4: IdentitySelector 端口

```ts
interface IdentitySelector {
  select(input: { callerId: string; sessionKey: string; model: string }): Promise<IdentityLease>;
  release(lease: IdentityLease, result: AttemptResult): Promise<void>;
}
```

本 change 只提供 `single-identity`（部署配置一个身份）与测试 fake。日池实现、跨通道共享储备和 `daily_cap` 由 scheduling 提供。选择器不可用或没有可用身份时返回 contracts 中对应错误；draft 码必须先转正才能在生产使用。

### D5: 断流与重试

- 尚未输出任何内容时，可按配置进行有限重试；重试必须使用新的 attempt_id 并记录换身份/重试原因。
- 已开始输出后不得换身份重放，保留已生成内容并返回可重试错误。
- 客户端断开时取消上游请求，结束 attempt 并释放并发租约。
- Google 侧 5xx 不被误判为身份配额耗尽；错误分类交 scheduling 的熔断规则处理。

### D6: 准入复用与抽取点

foundation 完成 Task 5–8 后，把 seat-router 中与具体路由无关的 APIKey 鉴权、模型授权、可信代理 IP、RPM、并发租约、correlation 与错误响应抽为 workspace 包。assistant-adapter 与 seat-router 都依赖该包，禁止复制一份后各自漂移。

抽取会修改 seat-router，因此必须在 foundation 当前 SDD 完成后串行合并；不与 foundation 的 Task 4–8 同改 app.ts。

### D7: 计量与台账

每次上游查询产生一条通道一 attempt 事件：`channel=assistant`、`query_count=1`、结果、耗时、身份与关联 ID。没有 token usage 时保持不适用，不估算 prompt/candidates token。

### D8: 测试与外部验收

- 录制/构造上游响应夹具：正常文本、非流式 JSON、异常 JSON、HTML 404、401/403/429、中途断流、客户端取消。
- 会话键稳定性测试：消息冗余字段与顺序变化不改变键，不同 caller 不碰撞。
- 实弹最小查询单独执行，记录项目、身份、消耗与请求 ID；E8 日池耗尽实验不在本 change 自动执行。

## Risks / Trade-offs

- Node 上游栈可能遇到本机曾出现的链路差异：以实际运行环境验证为准，保留 Python 探测作为诊断对照，但不把诊断脚本当生产实现。
- 共享准入包抽取可能影响 seat-router 在飞任务：放在 foundation 完成后单独提交并跑全量回归。
- 单身份实现只用于 M3 联调，不代表具备生产池化能力；部署文档必须明确这一限制。

## Open Questions

无阻塞项。图像、视频与 SA 显式分证均明确不在本 change。
