# Tasks

> ✅ **立项评审通过（2026-12-28，受用户委托代评）**：四工件经独立评审并完成 P1 修订（结论见本目录 review-notes.md）。实施放行：巡检自动化/子代理可创建 worktree 实施本 change，但必须遵守——任务内 BLOCKED-ON-USER/BLOCKED-ON-现场/烧额度与真实凭据项仍是硬门不得绕过；真实外部调用一律 mock；同文件串行合并纪律照 proposal 执行；绝不 git push。

任务顺序约束：任务组 0 是通道一的用户门探针；任务组 1 的契约与归一化是两通道共同基础；任务组 2 MUST 在 `harden-agy-runtime` 任务 1.4（`image_input_unsupported` 注册、seat-router `errors.ts` 同步、仅 data URI 的单图最小翻译，远程 URL 一律 400）合入 main 后开始，先 rebase 再改 `openai-translate.ts`；任务组 5 全部 BLOCKED-ON-E8/用户批准。每个任务的「预期」给出可判定结果；命令均在仓库根或对应服务目录执行。

## 0. 协议探针（通道一，用户门）

- [x] 0.1 零请求证据收集：在 `pocs/`、`docs/`、Virgo B.3/B.4、仓库内 DevTools 导出与 `services/assistant-adapter/test/fixtures/` 检索 streamAssist 请求体中的图像字段&（2026-12-29 巡检自实施注记：pocs/01-workbuddy-streamassist/scripts/streamassist_proxy.py:288,394 实证 v1alpha 有 sessions:addContextFile→fileIds 图像路径；fork 6ba5085 实证 v1 schema 无 fileIds 且拒绝，现行 adapter 只发 query.text；docs/superpowers/plans/2026-12-22 计划文档同证。结论=通道一支持性证据不足，按 D8 (c) 保守降级，探针归 0.3 BLOCKED-ON-USER）：在本 change 目录（apply 后可写入 design.md「探针记录」节；立项阶段只在 tasks 勾选备注）记录「找到/未找到」证据清单与文件路径，不修改任何服务代码。
- [ ] 0.2 离线候选夹具：用固定 1x1 PNG 的合成 base64（不得使用员工真实图片）为每个候选字段形态构造请求体快照与 adapter 转换试验，新增文件限 `services/assistant-adapter/test/fixtures/` 与 `test/unit/` 下测试（批准 apply 后）。预期：`npx vitest run test/unit/protocol-openai-request.test.ts` 可对候选 payload 断言字段形态；全程无真实网络请求，测试不依赖凭据。
- [ ] 0.3 BLOCKED-ON-用户批准：单次真实探针。用户书面确认后，用最小合成 PNG（<100 KB）、中性 prompt（如 “describe this image in one word”）与现有 adapter 凭据，经 Fastify inject/本地服务发恰好一次请求；优先复用现有测试身份，不新建凭据。预期：记录 HTTP 状态、SSE 首帧字段、错误体 code/message、是否产生 Google 查询与用量读数；出现服务条款字样 403 立即停止且不重试（Virgo B.3 纪律）。
- [ ] 0.4 探针结论回写：把结论三选一写入 `openspec/changes/add-multimodal-image-input/design.md` D8 的「探针记录（apply 阶段填写）」节：(a) 支持并记录确切字段；(b) 明确不支持并附证据；(c) 证据不足/未批准按保守降级。用户确认后把输入侧结论追加回 Virgo E8 附录相邻小节（apply 阶段才允许改仓外文件；本立项会话不执行）。预期：design.md 结论与任务组 3 的实现分支一一对应，规格中不存在未证实的「通道一支持图像」表述。

## 1. 契约与归一化

- [x] 1.1 依赖对齐检查：确认 `harden-agy-runtime` 任务 1.4 已合入 main。该任务已收窄为仅 data URI、远程 URL 一律 400：`shared/contracts/src/error-codes.ts` 存在非 draft 条目 `image_input_unsupported`（400、retry `none`、channel2），`services/seat-router/src/errors.ts` 联合与 `STATUS_BY_CODE` 含同名成员。码与本体的归属已定：错误码 `image_input_unsupported` 由 harden 登记并镜像 seat-router，远程 URL 拒绝的 reason 与文案归本 change，本 change 在其翻译入口之上承接远程 URL 抓取 + SSRF 防护与多图。在 `shared/contracts/` 执行 `npm test`（或该包实际 test 脚本），预期 error-codes 一致性用例通过；若 harden 未合入，本任务组 2 阻塞，只允许先做不碰错误码文件的 1.2-1.5。
- [x] 1.2 新增多模态契约模块：新建 `shared/contracts/src/multimodal-input.ts`，按 design D2 实现 content parts 宽松解析、`NormalizedContentPart`/`NormalizedRequest` 类型、MIME/`detail`/原因枚举、限制默认常量与纯函数 `normalizeImageParts(content, limits)`；不 import 任何 `services/` 代码；从 `src/index.ts` 导出。预期：`npm run typecheck --workspace @jupiter/contracts`（或根 `npm run typecheck`）通过。
- [x] 1.3 黄金向量测试：新建 `shared/contracts/test/multimodal-input.test.ts`，覆盖字符串 content、text/image_url 交错多图顺序、`{image_url:{url,detail}}` 与字符串 url 两种形态、`input_image`、驼峰 `imageUrl`、`detail` 缺省/非法、data URI 四白名单 MIME、畸形 base64、魔数不符、超数量/单图/总量、远程 URL 在默认 limits 下被拒；每条拒绝断言稳定 reason 且返回 detail 不含输入原文。预期：`npx vitest run test/multimodal-input.test.ts` 全绿。
- [x] 1.4 台账 `modality_counts` 扩展：修改 `shared/contracts/src/ledger-event.ts`，按 design D7 增加 optional strict 对象（images + 格式桶 + 大小桶），同步通道一/通道二事件 schema；新增/扩展 `test/ledger-event.test.ts` 黄金向量：带计数事件通过、缺省事件通过、含 `image_base64`/`image_url`/`url` 未知键被 strict 拒绝。预期：`npx vitest run test/ledger-event.test.ts` 通过。
- [x] 1.5 指标登记：在 `shared/contracts/src/metrics.ts` 的 METRIC_CATALOG 登记 `jupiter_multimodal_images_total`（counter，labels：`channel`、`format`、`size_bucket`、`result`、`reason`，source 指向本 change），并在 `test/metrics.test.ts` 补合法 label 集合断言。预期：metrics 契约测试通过，命名满足 `jupiter_` snake_case 正则。
- [x] 1.6 生成工件：在 `shared/contracts/` 执行 `npm run gen:artifacts` 重生成 `schemas/` 与 `data/`，检查 `git status` 仅出现与 1.2/1.4/1.5 对应的新增/变更文件；执行 `npm test` 全量，预期 artifact-drift、error-codes、ledger-event、metrics、smoke 全部通过。禁止手改生成物。
- [x] 1.7 错误码跨通道语义核对：若通道一对外需要 `image_input_unsupported`，先确认 `error-codes.test.ts` 不限制码的跨通道使用；若评审要求 channel 元数据精确，在同一 apply 内把 `errorCodeEntrySchema` 单值 `channel` 演进为 `channels` 数组（保留派生 `channel` 兼容或同步全部条目与测试），并同步 seat-router 一致性测试。&（2026-12-29 巡检裁定：error-codes.test.ts 不含 channel 元数据断言、不限制跨通道使用；adapter（通道一）复用 image_input_unsupported 拒绝图像，catalog channel=channel2 保持首定义域不动，如需精确化另立 change，不为此演进 schema）

## 2. 通道二多图与 URL 安全

- [ ] 2.1 rebase 与接缝确认：在独立 worktree/分支（用户批准 apply 后按全局 worktree 纪律创建 `.worktrees/add-multimodal-image-input`）rebase main，阅读 harden 1.4 落地的 `openai-translate.ts` 图像分支与错误处理；按 design D3 记录最终接缝（内联 `AcpPromptPart` 直传或内存 attachment loader）到 tasks 勾选备注。预期：harden 的单图测试与 `npm test` 在改动前先绿。
- [ ] 2.2 翻译层多图与顺序：在 `services/agy-shell/src/openai-translate.ts`（或新增 `src/image-content.ts` 纯模块后接线）用 `normalizeImageParts` 替换 `textOfContent`/user 分支的纯文本逻辑，保持 text/image 交错顺序与跨消息边界；`detail` 按 design D5 映射（未知能力前至少透传/记录，不报错合法枚举）；非法输入返回 400 `image_input_unsupported`，不得静默丢弃。预期：新增 `test/unit/image-normalize.test.ts` 覆盖多图顺序、四种 part 形态、畸形/超限拒绝，`npx vitest run test/unit/image-normalize.test.ts` 通过；既有 rounds/usage 测试不回归。
- [ ] 2.3 限制与配置：在 `services/agy-shell/src/config.ts`/`shell-config.ts` 增加 `AGY_SHELL_IMAGE_INPUT_ENABLED`（缺省 true）、`AGY_SHELL_IMAGE_MAX_COUNT`（4）、`AGY_SHELL_IMAGE_MAX_BYTES`（4 MiB）、`AGY_SHELL_IMAGE_TOTAL_MAX_ENCODED_BYTES`（6 MiB）、`AGY_SHELL_VISION_MODELS`（逗号分隔，缺省空）、`AGY_SHELL_IMAGE_REMOTE_URL_MODE`（deny/allowlist-proxy/passthrough，缺省 deny）、`AGY_SHELL_IMAGE_REMOTE_ALLOWED_HOSTS`、抓取超时/跳数配置；正数/枚举校验失败 fail-fast。预期：`npx vitest run test/unit/config.test.ts` 含非法值用例并通过；缺省配置下服务可启动。
- [ ] 2.4 远程 URL SSRF 防护：新增 `services/agy-shell/src/image-fetch.ts`，按 design D4 实现 URL 解析、DNS 全记录校验、`isBlockedIp`（环回/私网/链路本地/元数据/唯一本地/IPv4 映射）、固定 IP 建连、手动重定向 ≤2 跳逐跳校验、Content-Type/Content-Length/流式大小/超时、魔数嗅探与 base64 内联；不引入新运行时依赖（用 node:dns、node:net、node:http/https）。预期：新增 `test/unit/image-ssrf.test.ts` 用注入 DNS 与本地 http server 覆盖 `127.0.0.1`、`169.254.169.254`、`10.0.0.1`、`[::1]`、十进制/IPv4 映射编码、重定向跳入内网、超跳、超大响应、错 Content-Type、chunked 超限，全部拒绝并返回稳定 reason；测试不访问真实外网。
- [ ] 2.5 视觉能力门控与模型声明：改 `services/agy-shell/src/server.ts` 的 `/v1/models` 输出追加 `modalities`（视觉白名单内模型 `['text','image']`，其余 `['text']`，output `['text']`）；在 `handleChat` 归一化后、`breaker.check()` 前后的准入位置（实现时保持 breaker 语义不被绕过）增加门控：含图片且模型不在视觉白名单 → 400 `image_input_unsupported`（reason `model_vision_unsupported`），不创建 ACP 回合。预期：fastify/原生 inject 风格单测（沿用 rounds.test.ts 临时端口模式）断言白名单外模型收图得 400 且 fake-agy 未收到 prompt，白名单内正常；`/v1/models` 含 modalities 字段。
- [ ] 2.6 计量与台账接线：在 `services/agy-shell/src/metrics.ts` 实现 `jupiter_multimodal_images_total` 计数（按图逐张，labels 取枚举）；`AgyRuntimeEvent`/`ledger-sink.ts` 增加 `modalityCounts` 并映射进契约 optional 字段，成功/拒绝路径各有计数；日志只记数量/格式桶/大小桶/reason，禁止拼 base64、完整 URL 与提示正文。预期：扩展 `test/unit/metrics.test.ts`、`ledger.test.ts` 断言标签集合与事件 shape；grep 评审清单 `grep -nE "data:image|image_url.*url|content.*JSON.stringify" src/` 无原图入日志。
- [ ] 2.7 fake-agy 集成：扩展 `services/agy-shell/test/fixtures/fake-agy.mjs`（或新增录制夹具）把收到的 ACP image part 数量、MIME、顺序索引写入标记文件/rpc 日志；在 `test/unit/` 新增多图回合集成用例：两张图 + 交错文本经临时端口发往 `/v1/chat/completions`，断言 fake-agy 收到顺序与 base64 长度、SSE 正常收尾、台账 end 事件含 `modality_counts`。预期：`npm test`（services/agy-shell）全绿，`npm run typecheck` 无错误。
- [ ] 2.8 seat-agent 透传集成：在 `services/seat-agent/test/` 新增/扩展 inject 用例，向 `/v1/rounds` 发含多图 messages 的 body（8 MiB 内），用桩上游断言 `JSON.stringify` 转发体保留全部 part 与顺序；确认 `server.ts` bodyLimit 8 MiB 已覆盖，无需功能改动。预期：`npm test` 与 `npm run test:process` 全绿；若发现 bodyLimit 不足再在本任务调整并记录。
- [ ] 2.9 seat-router 跳点核对：运行 `services/seat-router` 全量测试确认 harden 同步的错误码联合无漂移；若 add-seat-dispatch 尚未落地代理且其 Fastify 缺省 bodyLimit 1 MiB 构成阻塞，仅做 bodyLimit 对齐（8 MiB，可用环境变量）并补一个 inject 断言，不修改调度/出票逻辑；否则在 design/tasks 备注依赖 add-seat-dispatch。预期：`npm test`（seat-router）绿；任何改动文件列表不超出 proposal Impact 声明。

## 3. 通道一实现/降级

- [ ] 3.1 按探针结论分支：若 0.4 结论 (a) 支持，新建/扩展 `services/assistant-adapter/src/protocol/` 图像转换模块，把归一化 image part 映射为探针确认的 streamAssist 字段（函数纯、可单测），改 `buildStreamAssistPayload` 与 `ChatRequest` 携带图像摘要；若结论 (b)/(c)，执行 3.2 的保守降级，不实现未证实字段。预期：代码路径与 design 探针记录一致；不存在「先按猜测字段上线」的实现。
- [ ] 3.2 显式拒绝语义（降级分支，也是支持分支对不支持分片的底线）：改 `extractMessageText`/`parseChatRequest`，图片分片走归一化校验；通道一不支持时抛 `AdapterError({ kind:'invalid_request', outboundCode:'image_input_unsupported', detail: 固定 reason })`，HTTP 400，错误消息点名 image content 但不含 URL/base64；禁止剥离图片后继续 `query.text` 成功。扩展 `errors.ts` 支持可选 outboundCode 并保留缺省 `internal_error`。预期：改写 `test/unit/protocol-openai-request.test.ts:354` 与约 595-602 行旧用例为新语义（断言 code 与不调用上游），`test/unit/errors.test.ts` 覆盖 outboundCode 合法码校验，全绿。
- [ ] 3.3 bodyLimit 与 models 声明：在 `services/assistant-adapter/src/server/app.ts` 把 `Fastify()` 调整为 `Fastify({ bodyLimit: config.bodyLimitBytes })`，`config.ts` 新增 `ADAPTER_BODY_LIMIT_BYTES`（缺省 8388608，正整数）；`/v1/models` 输出追加 `modalities`，探针支持且在 `ADAPTER_VISION_MODELS` 白名单内的模型为 `['text','image']`，其余 `['text']`。预期：`test/unit/server/app.test.ts`/`endpoints.test.ts` 覆盖超限 413、models modalities 与无视觉模型收图 400；`npm run typecheck` 通过。
- [ ] 3.4 上游 SSE 回归：支持分支下用 0.2 录制夹具扩展 `test/fixtures/` 与 `test/unit/assist-executor.test.ts`、`sse-parse.test.ts`，断言图像请求的 payload 快照与正常文本 SSE 解析不回归；降级分支下新增「图片请求不产生上游 fetch」用例（fetch stub 零调用）。预期：`npx vitest run test/unit` 全绿，夹具文件不含真实员工图片或有效签名（入库前人工检查）。
- [ ] 3.5 计量台账与脱敏：adapter `server/metrics.ts` 接 `jupiter_multimodal_images_total`（同 labels 枚举），`ledger/attempt-event.ts`/`sink.ts` 增加 `modality_counts`；在 `test/unit/redaction-e2e.test.ts` 增加 data URI/签名 URL 不出现在错误体与日志的端到端用例（即使误拼，redact 兜底或源头断言）。预期：台账黄金事件通过契约 schema 校验，redaction e2e 绿。

## 4. 计量隐私与测试

本组同时包含文档更新与规格校验收口任务（4.2-4.5）。

- [ ] 4.1 隐私评审清单：两通道分别执行 `grep -rnE "data:image|base64|image_url" src/` 人工核对每个日志/错误/台账写入点，确认只有计数、枚举 reason 与分片序号；检查测试夹具与 fake 输出无真实图片/签名。预期：在 PR 描述（apply 阶段）列出检查结果；本立项阶段不改代码。
- [ ] 4.2 接入文档：在 `docs/`（或实施时确认的 README/接入指南位置；本立项会话不创建/修改）更新：New API 渠道需开启/透传 vision 内容（确认渠道类型对 `image_url` content parts 的透传与模型重命名规则）、模型名与 `modalities` 对照表（初始：通道二按 `AGY_SHELL_VISION_MODELS` 配置、通道一文本-only 直到探针开放）、四级限制缺省值、data URI 与远程 URL 策略、隐私说明（不存图片/签名/提示正文）。预期：文档中的环境变量名、默认值、错误码与 `config.ts`/契约逐项一致。
- [ ] 4.3 契约与全量验证：在 `shared/contracts/` 跑 `npm test` 与 `npm run gen:artifacts` 后 `git diff --exit-code schemas data`（无漂移）；在 `services/agy-shell/`、`services/assistant-adapter/`、`services/seat-agent/`、`services/seat-router/` 分别跑 typecheck 与 test（seat-agent 含 `test:process`）。预期：全部退出码 0；任何 `.only`/skip 既有用例被移除或恢复。
- [ ] 4.4 规格校验：在仓库根执行 `openspec validate add-multimodal-image-input --strict`。预期：输出 `Change 'add-multimodal-image-input' is valid`，退出码 0；若报 Requirement 超 500 字符、缺 SHALL/MUST、缺 Scenario 或 delta 结构错误，只在 `openspec/changes/add-multimodal-image-input/` 内修正。
- [ ] 4.5 合并协调（apply 阶段）：与 harden-agy-runtime、add-seat-dispatch、complete-ledger-pipeline 的重叠文件按 proposal Impact 串行 rebase；契约错误码/指标/台账字段先行合入，服务代码随后，部署与文档最后。预期：每个合并在 main 上独立通过 4.3/4.4，不覆盖另一 change 已合入内容。

## 5. 真机验收（阻塞）

- [ ] 5.1 BLOCKED-ON-E8/用户：通道二真机多图对话。在 add-seat-dispatch 现场窗口与九江真机轮次合并执行，不单独发起真机动作；使用合成/公开授权测试图（非员工隐私图片），每轮单发：单图 PNG、两图交错文本、webp/gif 各一次（按能力矩阵裁剪），记录 agy 真实接受的 MIME/数量/大小上限与 token/额度表现。预期：成功路径返回视觉理解内容，失败路径返回 400 稳定码；实测限制与 design D5 缺省值的偏差回写 design 与本任务。
- [ ] 5.2 BLOCKED-ON-E8/用户：通道一探针真机复验（若 0.3 已执行则复用结论，不重复烧额度）；通道一开放图像前必须有一次批准的成功真机用例，否则保持文本-only 声明。预期：结论与 0.4 一致，`/v1/models` 声明与实际能力相符。
- [ ] 5.3 BLOCKED-ON-E8：计量与台账现场核对。真机轮次后核对 seat-ledger/日志（或当前内存 sink 输出）中 `modality_counts`、`jupiter_multimodal_images_total` 与隐私红线：无 base64、无签名 query、无提示正文；核对 E8 B.3/B.4 额度读数是否受输入图片影响（只读数，不做生成实验；生成额度实验仍归 E8 手册与 add-seat-pool-scheduling 5.5/5.6）。预期：现场记录回填 verification 报告（apply 阶段另建），任何隐私泄漏按缺陷立即修复并复查。
- [ ] 5.4 现场回写：把两通道上游能力矩阵（MIME、数量、大小、detail、URL 抓取责任方、计量口径）最终结论回写 `design.md` Context/D8 与 Virgo E8 对应小节；若实测推翻缺省限制或 SSRF 模式选择，另开修订任务或新 change，不在验收中临时改方案。预期：design 的「未知项」全部转为有证据的结论或明确保留 BLOCKED 状态。
