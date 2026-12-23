# verification-report — add-agy-runtime

验证日期：2026-12-23。验证人：主 agent（Task 13，tasks.md 4.3）。
分支：`add-agy-runtime`（BASE `3eb68f9`）。验证环境：macOS arm64，Node 22，本地 fake-agy 夹具，无网络依赖。

## 1. 结论

- tasks.md 1.1–4.3 全部实施并通过 SDD 逐任务审查（Task 1–12 各有独立审查，审查包在 `.superpowers/sdd/2026-12-22-add-agy-runtime/`）。
- 全量测试、两服务 typecheck、容器构建冒烟、`openspec validate add-agy-runtime --strict` 全部通过（数字见 §2）。
- 4.4 按范围约定跳过（控制台接线，属 add-admin-console 领地）。
- E1 等外部验收项全部未执行，见 §4。本报告不把 fake-agy 结果标为真实 agy/E1 验收。

## 2. 测试与静态检查结果

| 检查 | 命令 | 结果 |
|---|---|---|
| agy-shell 全量 | `npm test --prefix services/agy-shell` | 10 文件 64/64 通过（含 POC 03 十项离线断言移植） |
| seat-agent 单测 | `npm test --prefix services/seat-agent` | 7 文件 64/64 通过 |
| seat-agent 进程 | `npm run test:process --prefix services/seat-agent` | 3 文件 13/13 通过（含 drain 四场景，套件约 13.6s 无残留进程） |
| seat-agent typecheck | `npm run typecheck --prefix services/seat-agent` | 干净 |
| agy-shell typecheck | `npm run typecheck --prefix services/agy-shell` | 干净 |
| OpenSpec 校验 | `npx openspec validate add-agy-runtime --strict` | valid |
| 容器构建冒烟（Task 12） | 仓库根 context 构建两镜像 + 容器内复核 | 通过：uid=1000(node) 非 root、运行层无 typescript 等开发依赖文件、contracts/fastify/zod/dsh-* import 成功、无配置启动按预期 ConfigError fail-fast、writeReceipt 用 fake-agy 夹具端到端实测且宿主 sha256 与收据逐位一致。实施者与本任务审查员各自独立复跑均成功 |

POC 03 验收标准「原离线断言在新工程全部通过」由 `services/agy-shell/test/unit/poc-offline.test.ts` 满足：healthz、/v1/models、非流式 usage、流式帧序、热会话复用、并行 tool_calls、429 首停+冷却、TOS 冻结、Bearer 鉴权、breaker 单元十项一一对应。

## 3. spec 场景追踪（specs/agy-runtime/spec.md）

| Requirement / Scenario | 落地点 | 验证测试 |
|---|---|---|
| agy-shell 回合执行 / 流式回合完成 | agy-shell server.ts OpenAI 翻译层 | poc-offline 流式帧序断言；seat-agent api-contract 透传 |
| agy-shell 回合执行 / 客户端断开 | agy-shell abort 传播 | agy-shell 断开单测；seat-agent drain.test.ts 场景 d（SSE 全链路：slow-stream.log `stopped:cancelled` + rpc.log `session/cancel` + seat-agent 结算三层证据） |
| agy-shell 回合执行 / 输出开始后断流 | SIMULATE_MIDSTREAM_DROP 路径 | agy-shell 回合单测（断流→已出内容保留+可重试错误） |
| 会话同步与用量提取 / 上下文水位更新 | usage 提取层键名分离 | usage.test.ts（usage_update 键名缺席断言，不入账） |
| 会话同步与用量提取 / 缺少 usage | 缺失标记语义 | usage.test.ts（标记缺失原因，不填零值） |
| 身份目录与 MCP 隔离 / 两身份并行 | identity-dirs + spawn 参数 | seat-agent two-identities.test.ts（目录/端口/会话互不串）+ agy-shell mcp-isolation.test.ts（令牌不可跨用） |
| 身份目录与 MCP 隔离 / 非回环 MCP 访问 | 回环桥 127.0.0.1 绑定 | mcp-isolation.test.ts（非回环拒连、错误不泄令牌） |
| 版本固定与启动校验 / 摘要不匹配 | version-pin 先比对后执行 | version-pin.test.ts（比对失败拒绝启动、失败 version 只取收据自报值；writeReceipt 场景 f） |
| seat-agent 生命周期 / 进程异常退出 | 健康聚合+重启策略 | lifecycle.test.ts（退出→unhealthy→按配置重拉回 ready） |
| seat-agent 生命周期 / 空闲回收 | reaper 空闲阈值 | instance/reaper 单测（idleEligible 判定与回收停止） |
| seat-agent 生命周期 / 未认证管理请求 | 服务间 Bearer 认证 | auth.test.ts + api-contract.test.ts（无凭证 401，变更操作不执行） |
| 优雅排空 / 排空时有在途回合 | drain.ts 等待循环 | drain.test.ts 场景 a（等在途→stopped）/ b（超时未完成清单+OS 级 PID 探活不强杀）/ c（cancel 减计数） |
| 台账与可观测性 / ledger 尚未接入 | LedgerSink 可替换 | ledger.test.ts（inMemory/log sink，persisted:false 不宣称落库） |

MUST NOT 项（日志不含凭据/完整令牌/提示词正文/MCP 令牌）由 logger 脱敏单测与 ledger.test.ts 断言覆盖。

## 4. 外部验收清单（未执行）

以下项在本 change 内**未执行**，属 E1/E2 外部验收，fake-agy 结果不能替代：

1. 真实 agy 二进制的安装校验与 SHA-256 收据生成（runbook 有步骤，未在真实产物上跑过）。
2. `--gemini-dir`/`--app-data-dir` 对真实 agy 的隔离效果复核（夹具忽略未知参数，真实二进制行为未验证）。
3. `AGY_CLI_DISABLE_AUTO_UPDATE` 对真实 agy 的生效性。
4. Linux 容器：本机构建冒烟已通过（§2），但 compose 端到端、真实 agy 在容器内的运行与 E1 容器基线验证未执行（runbook 第 8 节逐项标注）。
5. ACP 协议与真实 agy 版本的兼容性（vendor 来源 dsh-agy-native `a93fb2b`，实际发布物版本待 E1 确认）。

## 5. 指标与错误码待注册清单

以下为本地待注册项，需回 contracts/metrics 或错误码目录登记（本 change 禁改 shared/contracts）：

- 指标六个（本地命名，暂未进 METRIC_CATALOG）：`jupiter_agy_process_start_failures_total`、`jupiter_agy_health_failures_total`、`jupiter_agy_round_cancels_total`、`jupiter_agy_mcp_timeouts_total`（注意：生产代码暂无自增点，vendor 无超时事件外露）、`jupiter_agy_usage_missing_total`、`jupiter_agy_process_rss_bytes`。
- 本地错误码 `round_timeout`（504）：不进 contracts（draft 阶段），需注册后转正。
- seat-agent 本地码均带 `_local` 后缀（`identity_unavailable_local` 等），与 contracts draft 码区隔。

## 6. 与 design/计划的偏差记录

1. **usageSource 'final'|'intermediate'**（Task 5 Ruling）：tool_calls 收尾回合的 end.usage 是 vendor 中间步估算，LedgerSink 只把 final 转台账事件防双计；代价是若判定有误，中间回合消耗台账不可见，靠日志补偿。
2. **breaker 随 POC 迁移**（用户确认）：定位为每身份上游保护，随 POC 03 原样迁入 agy-shell。
3. **quotatype 环境变量默认 'arjuna'**（用户确认）：contracts strict 六字段含 quotatype。
4. **drain 接口第三参数 DrainContext**：计划写 `drain(registry, opts)`，实际增加只读视图参数（roundId 数据源在 server.ts 登记表，registry 只有计数）；server.ts 路由逻辑零改动，冻结面兑现。
5. **场景 b round timeout 用 600000 而非简报字面 0**：agy-shell 配置校验拒绝 0（必须 >0），600000 远超测试时长语义等价（审查员核实 config.ts:111）。
6. **other 类上游错误保持 502 upstream_error**：Task 3 简报要求的有意偏离（errors.ts other→500 契约），台账 errorClass 口径已对齐。
7. **verify 配置来源归属**（Task 8 Ruling）：verify 所需收据路径/期望摘要由 seat-agent config 提供，Task 10 接配置面；writeReceipt 的部署侧归属落在 Task 12 runbook（含容器内实测示例）。
7. **MCP 超时计数 fallback**：简报预授权；生产代码无自增点，见 §5 待注册项。
8. **SIGTERM 排空编排未接线**：计划未要求；main.ts 注释已更新披露，归属调度/部署面。
9. **last_activity_at 为近似会话绑定**：以回合活动时间近似，spec「未过期会话绑定」的精确语义待后续核对（Task 9 审查裁定遗留核对项）。
10. **Task 12 构建层完整 `npm ci`**：计划原文「`npm ci --omit=dev` + tsc」字面跑不通（typescript 在 devDeps），构建层全量装、运行层 omit=dev；`npm ci` 对 `file:` 相对依赖只建链不装其依赖，contracts 的 zod 由 contracts 目录自装补齐（Docker 实测实锤）。
11. **Task 12 context 改仓库根**：单目录 context 覆盖不到 `shared/contracts`，改仓库根 context + 每 Dockerfile 同名 `.dockerignore` 白名单，镜像内 /srv 布局保持相对 symlink 深度成立。
12. **Task 12 `EXPOSE 8790`**：计划写「seat-agent 实际用 port 0」——核实 port 0 实为 seat-agent 拉起的 agy-shell 子进程（shell-process.ts 强制 `AGY_SHELL_PORT='0'`），seat-agent 自身 AGENT_PORT 缺省 8790，EXPOSE 按源码修正。

## 7. 遗留阻塞与待办

- 4.2 已落地并通过审查（commit `a706f6f`）：容器冒烟通过；seat-agent 镜像不含 agy-shell 运行树的缺口由 runbook 共享卷方案补齐且如实标注「未经端到端实测」，更稳的 bake 方案列入 runbook 遗留建议供 E1 轮采纳。
- 4.4 控制台接线：按范围约定跳过，归 add-admin-console。
- 全部 parked minors：台账实记 40 条，4 条已在后续任务闭环，开放 36 条（终审 triage：0 条归档前必处理、14 条归属下一 change——add-seat-pool-scheduling 9 条、add-seat-ledger 4 条、E1 准备轮 1 条、22 条接受为长期已知项）。逐条明细与单行理由见 `.superpowers/sdd/2026-12-22-add-agy-runtime/final-review.md` §8 与 progress.md。
