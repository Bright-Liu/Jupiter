# POC 03：agy-shell（通道二 OpenAI 服务壳）

## 结论

部分验证（离线部分）。把 dsh-agy-native 的八个源码模块原样拷入，外面新写一层 OpenAI 兼容 HTTP 服务与通道熔断器，组成独立服务 `agy-shell`。假上游（本地模拟 agy ACP 应答的脚本）下 10 项断言全过：协议两形态、热会话复用、工具回路、429 首停、TOS 403 冻结、鉴权。未接触真实 agy 与真实登录态，实弹对应生产设计篇实验 E7。

## 验证的额度

不消耗额度。全程离线：假上游不联网、不登录。本 POC 对应的额度通道是 Antigravity AI Developer tools 订阅周池（生产设计篇通道二），挂进 New API 后将以 `agy-gemini-*` 模型名提供。通道边界与 POC 02 相同：只消耗开发工具周池，不消耗 GE Assistant 查询池。

## 环境

| 项 | 要求 |
|---|---|
| 系统 | macOS / Linux |
| Node | ≥ 22.13.0（`node:sqlite` 为可选路径依赖） |
| 依赖安装 | `npm install`，钉 `@deepseek-ai/dsh-llm@0.2.2-rc.1` |
| 认证前置 | 离线测试无需任何凭据；实弹需 `agy login`（见 docs/auth-and-billing.md） |
| 网络 | 离线测试完全断网亦可；实弹需官方 agy 出网 |

## 步骤

```bash
cd pocs/03-agy-shell
npm install   # 预期：秒级完成，无报错
npm test      # 预期：tests 10 / pass 10 / fail 0
npm start     # 预期：输出 agy-shell-poc listening on 127.0.0.1:8787
```

`npm start` 需要本机有官方 `agy`（默认自动发现 `~/.local/bin/agy`，或用 `AGY_BIN` 指定）。离线验证不执行 `npm start`。

冒烟检查（实弹时执行）：

```bash
curl -s http://127.0.0.1:8787/healthz
# 预期：{"ok":true,"breaker":{...},"turns":0}；断网或未登录时 /v1/models 报 catalog_unavailable 属预期

curl -s http://127.0.0.1:8787/v1/models
# 预期：object 为 list，data 含 gemini 家族条目；失败说明 agy 握手或登录态有问题
```

## 配置（环境变量）

| 变量 | 默认 | 含义 |
|---|---|---|
| `AGY_SHELL_PORT` | 8787 | 监听端口（只绑 127.0.0.1） |
| `AGY_BIN` | 自动发现 | 官方 agy 二进制路径 |
| `AGY_SHELL_TOKEN` | 不鉴权 | 配置后 `/v1/*` 要求 `Authorization: Bearer` |
| `AGY_SHELL_429_THRESHOLD` | 2 | 窗口内 429 次数阈值，达到即进冷却 |
| `AGY_SHELL_WINDOW_MS` | 600000 | 429 计数滑动窗口（10 分钟） |
| `AGY_SHELL_COOLDOWN_MS` | 600000 | 冷却时长 |
| `AGY_SHELL_IDLE_MINUTES` | 15 | ACP 会话空闲回收 |
| `AGY_SHELL_STARTUP_TIMEOUT_MS` | 30000 | agy 握手与 session/new 超时 |

## 保号红线（实测核查项）

继承自 vendored 模块（POC 02 已实测），原型层再验证两条：

- 100% 官方二进制出网：服务只与 `agy acp --stdio` 子进程通信，自身不触任何 Google 端点。
- 不注入第三方 systemInstruction：session/new 不带 `systemPrompt.append` 与 `excludeDefaultComponents`（夹具对两者直接报错，断言通过即证明未触发）。
- 上游 429/403 第 1 次即刻熔断：acp-client 识别带内横幅立即 `session/cancel`，阻断 agy 内置重试风暴（夹具第二个横幅 `SHOULD_NEVER_REACH_ATTEMPT_2` 未出现，断言通过）。
- 剥离 `GEMINI_API_KEY` / `GOOGLE_API_KEY` / `AGY_ADC_AUTH`：binary.ts 净化子进程环境。

## 已知坑

- vendored 源码绑定 `@deepseek-ai/dsh-llm` 的类型（`ToolCallId` 等品牌函数是运行时值），不能抽接口绕开，只能按版本钉依赖。
- 会话粘滞依赖 replay 信封回贴：客户端下一轮必须原样带回上一轮 assistant 内容（OpenAI 常规用法即满足），内容被客户端改写会导致会话重建（正确性不受影响，只损失缓存命中）。
- `reasoning_effort` 是非标准扩展字段，映射到目录 effort；标准 OpenAI 客户端不带该字段时用目录默认档。
- 图片输入未接（OpenAI `image_url` 到 DSH ImageBlock 需要 attachment 引用，留待需要时补）。

## 结果与遗留

已验证（离线，夹具为 fake-agy.mjs）：

- OpenAI 非流式与流式（SSE）两种形态：role 首帧、文本增量、`finish_reason`、usage 帧、`data: [DONE]` 终止。
- 多轮热会话：同 `x-agy-session` 两轮请求只产生一次 `session/new`（rpc.log 计数断言），无 `<conversation_history>` 冷重放。
- 工具回路：并行两个 `tool_calls` 返回客户端，工具结果回传后在同一热会话续答（`Combined=L+R`）。
- 通道熔断：429 首停且阈值触发后新请求 503 `identity_cooldown`；TOS 类 403 首次即冻结，后续请求 503 `channel_frozen`。
- Bearer 鉴权：无令牌 401，有令牌 200。

遗留（后续方向）：

- 实弹：真实 agy + 测试账号登录态下的同套断言，即生产设计篇 E7 的实弹部分；需 E1 登录部分先行。
- 多身份调度（seat-router）与进程批量管理（seat-agent）：本原型单身份单进程，明确不在范围内。
- Anthropic 协议入参、图片输入、台账落库（当前 usage 只在内存 ledger）、按员工令牌归因：M3/M4 阶段。
- Windows 凭据槽租约路径：vendored 代码包含，原型只在 macOS 验证。

## 资产与指针

- vendored 模块：fork `Bright-Liu/dsh-agy-native` commit `a93fb2b` 的 `src/` 八文件原样拷贝（`src/vendor/`），未改一行；夹具 `fixtures/fake-agy.mjs` 同源，仅追加 `SIMULATE_TOS_403` 场景。
- 知识库生产设计篇（本 POC 的组件定义与熔断语义）：`./02_wiki/06_projects/202612_reverse_antigravity/02_architecture/seat_pool_production_design.md`
- 知识库详细设计篇（vendored 模块的源码级说明）：`./02_wiki/06_projects/202612_reverse_antigravity/03_detailed_design/dsh_agy_native_and_link_deep_dive.md`
- 知识库实现篇（模块逐文件精读）：`./02_wiki/06_projects/202612_reverse_antigravity/04_implementation/dsh_agy_native_source_code_reading.md`
- 前置 POC：`./pocs/02-dsh-agy-native/README.md`（同内核的 dsh 插件形态实测）
- 脱敏测试输出：本目录 `evidence/test-output.txt`
