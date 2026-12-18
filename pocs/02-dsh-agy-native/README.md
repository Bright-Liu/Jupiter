# POC 02：dsh-agy-native（Antigravity ACP 通道）

## 结论

已验证。dsh-agy-native 插件把 dsh（DeepSeek Harness）接到本机官方签名 `agy` CLI 的 ACP（Agent Client Protocol，宿主与编码 agent 之间的 stdio JSON-RPC 2.0 协议）通道：53 项离线断言 52 过 1 跳过，零 Token doctor 识别订阅档位，纯文本实弹走通，78 次 MCP 工具调用全部返回结果。

## 验证的额度

Antigravity AI Developer tools 订阅周池额度。清单与未证实点见仓库根 `docs/ge-quota-mechanism.md`。

通道边界（实测确认）：

- 此通道只消耗 AI Developer tools 额度，不消耗 GE Assistant 查询池。
- 无 HTTP/OpenAI 接口，不能直接填入 WorkBuddy 或 New API。

## 保号红线（实测核查项）

- 100% 官方二进制出网（`agy acp --stdio`），包内零第三方 OAuth 凭据。
- 不注入第三方 `systemInstruction`，避开 Cloud Code 网关的指纹拦截（假 429 → 403 封禁链）。
- 上游 429/403 第 1 次即刻熔断：下发 `session/cancel` 阻断 `agy` 内置 8 次重试风暴。
- 自动剥离 `GEMINI_API_KEY` / `GOOGLE_API_KEY`，防误扣按量计费额度。

## 步骤

1. 环境准备：Node.js ≥ 22.13.0；Antigravity.app 已安装且 `agy login` 完成。
2. 零 Token 诊断（不消耗额度）：

```bash
npx dsh-agy-native doctor
```

预期结果：输出订阅档位（实测 Gemini Enterprise Plus）与模型路由清单（实测 11 条路由、28 个原始变体）。

3. 安装插件：

```bash
dsh plugin --profile headless add -w dsh-agy-native
```

预期结果：插件装入对应 profile，重启 dsh 服务后生效。

4. 纯文本实弹：headless profile 发起一次对话。
   预期结果：官方 `agy` 出网，模型返回精确验证令牌，退出码 0，stderr 干净。
5. 工具桥实弹：先确认企业策略已放行 MCP（见下方已知坑），再发起带本地工具的任务。
   预期结果：提示词携带 `mcp_dsh_*` 桥请求，工具调用全部返回结果。

## 已知坑

- 企业管控策略默认阻断 MCP 工具桥。症状：真实提示里没有 MCP 桥请求，模型改调 `agy` 内置 `run_command`/`read_file`，被插件权限应答器以 `user denied permission` 拒绝。管理员启用 `mcp_enabled` 并放宽文件与终端策略后恢复（`mcp_controls` 从 `{}` 变为 `{mcp_enabled:true}`）。
- `agy` 装在 `~/.gemini/bin/agy` 时不在插件自动发现清单。

## 结果与遗留

已验证：

- 纯文本链路端到端（官方 `agy` 1.5.30 出网）。
- 78 次 MCP 工具调用、78 个结果、无 MCP 层错误（企业策略放行后同一会话）。
- 全模型家族自动发现：Gemini 4 Neon（含 xhigh）、Gemini 4 Carbon、Claude Opus 5.5 等。

遗留：

- `test:live` 实弹套件未跑（需 `DSH_AGY_LIVE_TEST=1` 门控，消耗更多订阅额度）。
- web GUI profile 的生效验证依赖服务重启，未完成。
- 周池计量的重置时点观测未开始。

## 资产与指针

- 源码：fork `Bright-Liu/dsh-agy-native`（upstream `weijiafu14/dsh-agy-native`）。改码以 fork 提交为准，跨 fork 关键 patch 导出见本目录 `patches/`。
- 知识库验证档（执行细节、前后策略对照、调用分布、Token 计量）：`./02_wiki/06_projects/202612_reverse_antigravity/05_testing/dsh_agy_native_local_verification.md`
- 知识库源码精读：`./02_wiki/06_projects/202612_reverse_antigravity/04_implementation/dsh_agy_native_source_code_reading.md`
- 知识库深度设计：`./02_wiki/06_projects/202612_reverse_antigravity/03_detailed_design/dsh_agy_native_and_link_deep_dive.md`
