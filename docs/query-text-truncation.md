# queryText 截断方案（add-query-text-truncation，2026-12-29 落地）

维护约定：本文是方案详档，供后续分析与优化时参考。现象与排障过程见 [troubleshooting.md](troubleshooting.md) 案例 2c，两文互链不重复。

## 结论

adapter 把超长的对话历史截到 16KB 再送 GE。这个上限挡住了「会话越长首 token 越慢、最终两分钟超时失败」的恶化曲线。截断保留首段（system 提示词）与自最新消息向回填充的尾部段，中间插固定标记。会话键摘要取消息原文，不随截断漂移。

## 背景与术语

请求链路：

```
dsh → New API → assistant-adapter → 海外 Squid → GE streamAssist
```

- queryText：adapter 把 OpenAI messages 数组渲染成的一条纯文本，作为 GE streamAssist 的 query.text 发送。渲染规则来自 POC：多于一条消息时按 `[ROLE]: text` 段空行连接，system 段角色标 `[SYSTEM]`，单条消息直接用文本。- 首 token：从请求发出到上游吐出第一个内容字节的耗时。
- SSE：服务器逐行推送事件的长连接格式。
- 段（segment）：一条消息渲染后的文本块，截断算法的操作单元。

## 问题

### 现象

dsh 长会话首 token 从 29.8s 一路恶化到超过 120s，被 adapter 的入站静默超时掐断，dsh 报 `upstream error: do request failed`。

### 实测数据

Pod 内探针（复用 [ge-upstream-probe.cjs](ge-upstream-probe.cjs) 的出海路径）按体积实测：

| query 体积 | 首 token |
|---|---|
| ~0.1KB | 4.5~6s |
| 12.6KB | 6.6~7.0s |
| 81KB | 20s 时连 HTTP 响应头都没回 |
| dsh 真实长会话（几十 KB） | 29.8s → >120s |

结论：GE streamAssist 的首 token 延迟随查询体积超线性恶化。体积到几十 KB 后，首 token 超过任何合理等待。

### 根因

adapter 照 POC 把全部对话历史拼进一条 queryText。dsh 每轮带全量上下文，会话只增不减，查询体积随之只增不减。长会话撞死是必然，调大超时只是死得更晚。

## 候选方案与选型

| 候选 | 效果 | 成本与风险 |
|---|---|---|
| queryText 截断（已落地） | 首 token 有界（16KB 约 7~11s） | 改一个解析函数；代价是超限旧上下文对 GE 不可见 |
| streamAssist session 复用 | 治本，只发增量 | 需设计 session 生命周期与多副本一致性，工程量大 |
| 静默超时抬到 300s | 兜底不死 | 纯配置；长会话每条等 2~5 分钟 |

落地组合是「截断 + 300s 兜底」，当天完成并发版。session 复用列入后续优化（见文末）。

## 详细设计

代码位置：

- 算法与接线：`services/assistant-adapter/src/protocol/openai-request.ts`，核心函数 `truncateSegments`、`cutAtUtf8Boundary`，标记常量 `QUERY_TEXT_TRUNCATION_MARKER`。
- 配置：`services/assistant-adapter/src/config.ts`，环境变量 `ADAPTER_QUERY_TEXT_MAX_BYTES`。
- 测试：`services/assistant-adapter/test/unit/protocol-openai-request.test.ts`（9 用例）与 `test/unit/config.test.ts`（3 用例）。

### 配置

- 环境变量 `ADAPTER_QUERY_TEXT_MAX_BYTES`，整数，非负。
- loadConfig 缺省 16384。
- 显式 0 为关闭（恢复全量历史行为）。
- 手工构造的测试配置未设置该字段时同样关闭，与 toolSimulation 字段口径一致。
- 上限作用于 queryText 历史部分的 UTF-8 字节数，不是字符数。中文每字 3 字节，16KB 约合 5400 字。

### 截断算法

输入是段数组与 maxBytes，输出仍是段数组（连接、trim 由调用方完成）。逐步规则：

1. 计算每段 UTF-8 字节长。总开销 = 各段字节和 + 2×(段数−1)，2 是段间连接符 `\n\n` 的开销。
2. 总开销 ≤ maxBytes：原样返回，不做任何改写。
3. 尾部预算 tailBudget = maxBytes − 标记字节 − 2。标记 `……（更早的历史消息已截断）……` 共 48 字节。
4. 头段决策：段数 > 1 且 sizes[0] + 2 + 256 ≤ tailBudget 时保留首段（首段通常是 system 提示词），tailBudget 再扣首段字节与连接符。不满足则弃头。
5. 256 是 `TRUNCATION_MIN_TAIL_BYTES`：头段挤占后给最新上下文留的最小空间。头段太挤时弃头保尾，最新上下文优先。
6. 尾部填充：从最新段向回逐段收整段，每段计自身字节加一个连接符。某段放不下即停止，不收半段。
7. 硬切兜底：若一段都没收下（最新段独占超预算），对最新段做字节级硬切到 tailBudget，保证最新消息至少部分在场。
8. 输出 = [头段] + 标记 + 收下的尾部段，以 `\n\n` 连接。

### 生效位置

`parseChatRequest` 内，拼接与空回退之后、工具协议段之前：

1. 全部消息渲染成段，连接 trim 得 joined；全空回退固定文本「继续」（6 字节，恒不触发截断）。
2. 配置 > 0 且 joined 超 maxBytes 时，对原始段数组执行 `truncateSegments` 后重新连接 trim。
3. 工具协议段（tool-simulation 生效时）在其后追加，不受本上限约束。协议段体积由 `ADAPTER_TOOL_SIM_MAX_SCHEMA_BYTES`（缺省 32768）单独约束。生产 dsh 路径走丢弃模式，无协议段，上限即全量。

### 关键决策与理由

- 按字节不按字符：GE 计量与网络传输都以字节为准，字符数会低估中文占比。
- 整段保留、只有最新消息才硬切：中间消息切半会产生语义残片，误导模型；最新消息是本轮问题所在，宁可切也不可丢。
- 缺省 16384：依据 12.6KB≈7s 实测点，16KB 把首 token 压在约 7~11s 量级，同时给标记、system 段留余量。不是理论最优值，可再校准（见优化方向）。
- 硬切按 UTF-8 边界回退：预留 3 字节给省略号「…」，从切点向回跳过 `0b10xxxxxx` 连续字节，避免切断多字节序列产生乱码。
- 会话键不漂移：会话键摘要输入（systemPrompt 与 firstUserMessage）取自消息原文，不经过截断函数。截断只改 queryText，会话键在会话增长过程中保持稳定。
- 标记用中文固定文本：与角色前缀形态区分，不与 `[SYSTEM]`/`[USER]` 等语法混淆。

### 不变量

- 输出总字节 ≤ maxBytes（含标记与连接符开销；trim 只减不增）。
- 最新消息必有至少部分内容在场。
- 未超限的请求逐字节不变（标记不出现）。
- 配置为 0 或字段未设置时行为与修复前逐字一致。

## 部署与回滚

- 现役镜像 `assistant-adapter:35a6765`，对应 master 35a6765。
- 当前 ConfigMap 未显式配置该键，走代码缺省 16384。模板 `deploy/k8s/assistant-adapter.yaml` 有注释示例，启用时需同时给 Deployment env 加 `configMapKeyRef` 引用（env 是逐键引用，只加 ConfigMap 键不生效）。
- 回滚选项一（保留修复、关截断）：ConfigMap 设 `ADAPTER_QUERY_TEXT_MAX_BYTES: "0"` 并加 env 引用，rollout restart。
- 回滚选项二（整体回退）：`kubectl -n jupiter set image deploy/assistant-adapter assistant-adapter=harbor.op.moldex.top/jupiter/assistant-adapter:44c7dea`。44c7dea 无截断，静默超时 120s，长会话会复发。
- 验证 env 注入的命令与预期：

```bash
kubectl -n jupiter exec <adapter-pod> -- printenv ADAPTER_QUERY_TEXT_MAX_BYTES
# 预期输出 16384（未配置时该变量不存在，属正常，代码缺省生效）
```

## 真机验证记录（2026-12-29）

1. 51.4KB 全历史会话（system + 三条约 12KB 轮次 + 最新短问题，直连 adapter）：status 200，首 token 10.95s，总 12.9s。台账 success 行 first_chunk_ms=10832。
2. 截断生效实证（暗号探针）：45KB 会话的最早消息里埋「联络暗号是苹果」，最新消息问暗号。GE 答复「背景资料里没有记录暗号」，证明早期内容确实被截掉。首 token 4.3s。
3. 未超限回归：短请求（~0.1KB）正常应答，行为与修复前一致。

台账判据命令：

```bash
kubectl exec -n jupiter postgres-0 -- psql -U jupiter -d jupiter -tAc \
  "set search_path to seat_ledger; select finished_at, status, first_chunk_ms, total_ms from attempts order by finished_at desc limit 4"
# 预期：success 行 first_chunk_ms 在 4000~11000 区间（体积依赖），不再出现 total_ms≈120000 且 first_chunk 为空的 cancelled 行
```

## 后续优化方向

按预期收益排序：

1. streamAssist session 复用（治本）。GE streamAssist 响应自带 sessionInfo，adapter 当前弃用、每轮全量重发。改造要点：响应侧按会话键记录 session；请求侧改发 session 标识 + 本轮增量；处理 session 过期与重建；双副本无状态约束下 session 需外置存储或粘性路由；dsh 未提供 conversation id，沿用现有会话键派生（systemPrompt + 首条 user 消息 + 显式 user 字段）；历史编辑回滚分支的 delta 语义需要定义。落地后 query 体积回到单轮增量量级，截断上限只作安全网。
2. 上限再校准。当前 16384 依据单日探针数据。GE 侧策略可能变化，建议季度重跑体积探针（0.1KB/12.6KB/48KB/81KB 四点），按新曲线重定价。
3. 观测补强。台账 attempts 表加 query_bytes 列，量化真实会话体积分布与截断触发率。有分布数据后，上限从拍脑袋变成有据可调。
4. 首帧心跳。adapter 在等 GE 首 token 期间向 caller 发 SSE 注释帧（`: keepalive`）保活 socket。对一切「上游慢导致静默超时」类问题通用，与截断互补。改动点在 executor 的 SSE 写出层。
5. 客户端协作。dsh 侧做历史压缩或滚动摘要，从源头控制上下文体积。需要 dsh 侧排期，adapter 无法单方面推进。

## 相关文档

- [troubleshooting.md](troubleshooting.md)：案例 2c 现象与排障过程。
- [ge-upstream-probe.cjs](ge-upstream-probe.cjs)：体积探针的出海路径基座。
- [ge-quota-mechanism.md](ge-quota-mechanism.md)：GE 额度机制（截断上限与日池额度是两个独立维度）。
