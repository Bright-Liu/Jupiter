# Proposal

> ✅ **立项评审通过（2026-12-28，受用户委托代评）**：四工件经独立评审并完成 P1 修订（结论见本目录 review-notes.md）。实施放行：巡检自动化/子代理可创建 worktree 实施本 change，但必须遵守——任务内 BLOCKED-ON-USER/BLOCKED-ON-现场/烧额度与真实凭据项仍是硬门不得绕过；真实外部调用一律 mock；同文件串行合并纪律照 proposal 执行；绝不 git push。

## Why

图片输入在 Jupiter 两条通道上都未形成完整能力，且风险形态不同。

- 通道二（New API → seat-router → seat-agent → agy-shell → agy/Antigravity）当前**静默丢图**。`services/agy-shell/src/openai-translate.ts` 的 `textOfContent`（约 74-83 行）只读取 `part.text`，`buildRequestMessages` 的 user 分支（约 119-123 行）只产出 `{ type: 'text', text }` 块；content 数组中的 `image_url` 被跳过，请求仍以纯文本成功返回。POC 记录 `pocs/03-agy-shell/README.md` 第 69 行写明「图片输入未接，OpenAI `image_url` 到 DSH ImageBlock 需要 attachment 引用，留待需要时补」。
- 基础缺陷修复（单张 `image_url` 翻译、不支持类型返回 400、新契约码 `image_input_unsupported` 并同步 seat-router `errors.ts` 联合）已由并行 change `harden-agy-runtime` 任务组 1（tasks 1.4、design D8、spec 需求「图像输入翻译与明确拒绝」）认领。本 change **不重复该 bug 修复**，而是在其落地的翻译入口与错误码之上，做完整多模态输入能力：多图与顺序、限制值、远程 URL 安全、模型视觉声明、计量隐私，并覆盖通道一。
- 通道一（assistant-adapter → GE streamAssist v1）当前对图片是**显式 400 拒绝**而非静默：`services/assistant-adapter/src/protocol/openai-request.ts` 的 `extractMessageText`（约 119-121 行）对任何非 text 分片抛 `unsupported content part type`，单测 `test/unit/protocol-openai-request.test.ts` 第 354 行钉住该拒绝。但 streamAssist v1 是否支持内联图像（base64/data URI、GCS 引用或其他字段形态）在仓内没有证据；归档的 assistant-adapter spec 明确上游请求只使用 `query.text`，不得依赖 `input` 等 v1alpha 字段。本 change 必须先做用户门控的协议探针，**不得在规格中谎称通道一已支持图像**。
- 限制值存在跳点不一致：agy-shell 原生 HTTP 与 seat-agent Fastify 的请求体上限均为 8 MiB（`agy-shell/src/server.ts:49`、`seat-agent/src/server.ts:166-171`），而 assistant-adapter `Fastify()` 未设 bodyLimit（`assistant-adapter/src/server/app.ts:379`，Fastify 缺省 1 MiB），seat-router `buildApp` 同样未设 bodyLimit（`seat-router/src/app.ts:43`，缺省 1 MiB）。base64 图像约有 4/3 膨胀，多图请求会在 adapter/router 边界提前 413。
- 隐私红线明确：`shared/contracts/src/ledger-event.ts` 用 strict schema 拒绝未知键并列出禁存字段（员工邮箱、New API 令牌、提示词正文等）；`assistant-adapter/src/redact.ts` 只脱敏凭据，不负责图片数据。图片字节、URL 签名参数、员工提示正文一旦进入日志、错误体或台账即构成越权留存。
- E8 附录 B.3（Virgo `seat_pool_production_design.md` 约 1662-1731 行）实验的是**生图与视频生成额度**（图片 Standard 5 张/Plus 10 张每日等），属于「生成」侧与额度实验；本 change 只做「输入理解」，生成侧与额度数字仍归 E8（`add-seat-pool-scheduling` tasks 5.5/5.6 与 Virgo 实验手册）。

## What Changes

### A. 统一多模态输入模型与共享契约

- 在 `shared/contracts/` 新增多模态输入的 Zod schema 与框架无关纯函数：OpenAI Chat Completions content parts 归一化（`text`、`image_url{url,detail}`，兼容 `input_image`、驼峰 `imageUrl`、字符串形态 `image_url: "<url>"`），输出保留原始交错顺序的有序 part 序列；定义 MIME 白名单（image/png、image/jpeg、image/webp、image/gif）、`detail` 枚举（auto/low/high）、数量/单图/总字节/请求体限制常量与低基数拒绝原因枚举。
- 契约扩展：`/v1/models` 模型对象新增 `modalities: { input: string[]; output: string[] }` 声明（OpenAI 兼容的追加字段）；台账事件新增**可选** `modality_counts` 严格对象（图片数、格式桶计数、大小桶计数，全部为计数枚举，无字节/URL）；新增指标 `jupiter_multimodal_images_total` 并登记 METRIC_CATALOG（labels：`channel`、`format`、`size_bucket`、`result`、`reason`）。
- 契约纪律：schema 变更配黄金向量（合法/拒绝/禁存三组），运行 `npm run gen:artifacts` 重生成 `schemas/`、`data/` 并过 artifact-drift；错误码**复用** harden 转正的 `image_input_unsupported`（400、retry none），不新造同义码。若通道一需要以该码作为对外 code，apply 时与 harden 已落的 `error-codes.ts`/seat-router 一致性测试协调，必要时仅扩展 channel 元数据，不改动码集合与 HTTP 状态。

### B. 通道二（agy-shell 主改，seat-agent/seat-router 跳点核对）

- 在 harden-agy-runtime 任务 1.4 落地的翻译入口上扩展：多图与图文交错顺序保真；data URI 解码、MIME 白名单与魔数校验；数量/单图/总编码字节/请求体四级限制（缺省值见 design.md，全部可经环境变量调整）；`detail` 到上游能力矩阵的映射。
- 远程 http(s) 图片 URL 安全策略：缺省只允许 `data:` URI，远程 URL 返回 400 `image_input_unsupported`（原因 `remote_url_disabled`）；显式配置主机白名单与抓取模式后由 agy-shell（或 seat-agent 代理层）抓取，实施 SSRF 防护（拒环回/私网/链路本地/云元数据地址、DNS 解析后校验、逐跳重定向校验、Content-Type 与大小/超时限制），抓取后内联为 base64 图像块；若探针证明 agy 可自行取用 URL 而选择透传模式，design.md 写清 SSRF 责任边界（发起抓取的是 Pod 内 agy 进程还是云端）与网络策略依赖。
- 视觉能力门控：`GET /v1/models` 输出 `modalities`；视觉模型来源在目录能力字段未证实前用显式配置白名单（如 `AGY_SHELL_VISION_MODELS`）保守声明；向未声明 image 输入的模型发图在调用上游前返回 400 `image_input_unsupported`（原因 `model_vision_unsupported`）。
- 观测：回合事件携带 `modality_counts` 摘要并映射进台账事件；图片指标在 agy-shell `metrics.ts` 落地；日志与错误只记低基数原因，不记字节/URL 签名。
- 跳点：seat-agent 已原样转发 `body.messages` 且 bodyLimit 8 MiB，预期无需功能改动，仅补多图转发集成测试；seat-router 的 bodyLimit 缺省 1 MiB，在其真实分发代理落地的 change（add-seat-dispatch）中协调对齐，本 change 只提要求与测试夹具，不抢改其分发逻辑。

### C. 通道一（assistant-adapter，探针先行、两种结局）

- 阶段 0（用户门）：先用仓内/DevTools 导出的录制证据离线枚举 streamAssist v1 可能的图像字段形态（`query` 内图像字段、`query.parts`、内联 data 或 GCS 引用），用录制 SSE 夹具做不发真实请求的转换试验；再由用户**单次批准**一个最小真实图像请求完成探针，遵守 Virgo B.3 单发纪律与「出现服务条款 403 立即停止」。
- 探针证明支持：实现 OpenAI part → streamAssist 图像字段的转换、SSE 回归夹具、`modalities` 声明与计量，通道一按能力矩阵开放。
- 探针证明不支持或未完成批准探针：保留并升级现有显式 400 拒绝为稳定错误语义（对外 `image_input_unsupported` 或经评审的既有码，错误消息点名图片分片），**禁止剥离图片后按纯文本成功**；`/v1/models` 与接入文档标注通道一文本-only；探针结论回写本 change design.md 的探针记录节，并在 apply 阶段经用户确认后回写 Virgo E8（本立项阶段受闸门限制不改 Virgo）。

### D. 测试、文档与验收

- 纯函数单测：归一化（data URI/多图/顺序/畸形 base64/`input_image`/驼峰别名）、限制边界、SSRF（注入 DNS 与本地重定向服务器，覆盖内网/元数据/重定向跳入内网/超大响应/错 Content-Type，不发真实外网）。
- 集成：agy-shell 沿用 `test/unit/rounds.test.ts` 的临时端口 + fake-agy 模式扩展录制图像块断言；assistant-adapter 用 Fastify inject 与 `test/fixtures/` 录制上游夹具；契约包黄金向量与 artifact-drift；seat-agent 多图转发 inject。
- 真机多模态对话与 E8 额度实验标 BLOCKED-ON-E8/用户批准，并入 add-seat-dispatch 现场窗口，遵守单发不烧池纪律。
- 实施期更新接入文档：New API 渠道是否透传 vision 内容、模型名与模态对照、限制值、隐私与远程 URL 策略。

## Non-goals

- **图片生成、视频生成与编辑**：归 Virgo B.3/B.4 的 E8 功能账实验与 `add-seat-pool-scheduling` 5.5/5.6 及未来生成侧 change；本 change 只处理「输入理解」，不实现任何生图/视频端点，不标定生成额度数字。
- **语音/音频输入输出**：不实现 `input_audio` 等音频分片；若通道一探针零成本证明附带音频能力，另开 change 承接，不并入本 change。
- **文件/PDF 上传、文档解析与 RAG**：不处理 `file` 分片、对象存储落地、GCS bucket 上传或图片持久化；远程图片只在请求生命周期内内存处理，不落地对象存储。
- **私有多模态协议复刻**：不绕过上游服务条款复刻未授权的私有多模态协议（族三 T5 禁止项）；通道一探针只做一次批准的真实请求与夹具录制，不做协议逆向批量探测。
- **不重复 harden-agy-runtime 任务组 1 的基础修复**：错误码登记、seat-router `errors.ts` 同步、单图最小翻译以该 change 为先；本 change 与其重叠文件（`openai-translate.ts`、`shared/contracts/`）的合并 MUST 串行 rebase。
- 不改七态状态机、调度出票、额度策略、控制台页面与集群资源；部署清单仅在 apply 阶段经批准后调整 bodyLimit/环境变量注释。

## Capabilities

### New Capabilities

- `multimodal-input`：统一图像输入能力，覆盖两通道内容归一化与顺序保真、data URI 校验与输入限制、远程 URL SSRF 安全策略、模型视觉能力声明与拒绝、通道一探针门控与显式降级、隐私最小化与低基数模态计量。该 capability 是跨两通道的输入面契约，不替代 `agy-runtime` 与 `assistant-adapter` 既有 capability；harden-agy-runtime 归档后其图像翻译需求是本能力在通道二的实现基础。

## Dependencies

- `harden-agy-runtime` 任务组 1（tasks 1.4、design D8、spec「图像输入翻译与明确拒绝」）：先交付 `image_input_unsupported` 契约码、seat-router `errors.ts` 联合同步与单张 `image_url` 最小翻译；本 change 的通道二多图、限制、SSRF 与计量在其翻译入口和错误码之上扩展，重叠文件合并 MUST 串行 rebase。
- 共享契约流程：台账字段、指标与模态声明走 `shared/contracts` 评审、黄金向量与 `npm run gen:artifacts` 生成物同步，参考已归档的 `2026-12-24-add-contracts-neutral-artifacts` 中立化流程。
- E8 与真机窗口：真实上游多模态请求、通道一协议探针与输入侧额度观察依赖用户批准；真机多图验收搭 `add-seat-dispatch` 现场窗口与 `add-seat-pool-scheduling` 5.5/5.6 的 E8 节奏，生图/视频额度实验仍归 Virgo B.3/B.4 与 E8。
- 部署跳点：seat-router 的 bodyLimit 对齐依赖或协同 `add-seat-dispatch` 的真实分发代理；网络出站 SSRF 兜底依赖 `harden-egress-network` 的 NetworkPolicy/egress 成果。

## Impact

- 代码目录（apply 阶段，批准后）：`shared/contracts/src/`（新增多模态 schema/纯函数、`ledger-event.ts` 可选字段、`metrics.ts` 指标、可能的错误码 channel 元数据扩展）与 `shared/contracts/test/`、`schemas/`、`data/` 生成物；`services/agy-shell/src/`（新增多模态归一化/校验/SSRF 模块，改 `openai-translate.ts`、`server.ts`、`metrics.ts`、`ledger-sink.ts`、`config.ts` 及测试/fixtures）；`services/assistant-adapter/src/`（`protocol/openai-request.ts`、新增多模态模块、`server/app.ts` bodyLimit 与 models、`errors.ts` 对外码、`ledger/attempt-event.ts`、`metrics.ts` 及测试/fixtures）；`services/seat-agent/`（预计仅测试与注释，`server.ts` 已具备 8 MiB 与透传）；`services/seat-router/`（bodyLimit 协调与错误码一致性测试，主体随 add-seat-dispatch）。
- 合并依赖：harden-agy-runtime 任务 1.4 先行（错误码与翻译入口）；契约中立化流程（黄金向量 + 生成工件）参考 `2026-12-24-add-contracts-neutral-artifacts`；真机窗口依赖 add-seat-dispatch 现场与 E8 用户批准。
- 配置与回滚：新增环境变量全部带缺省与 kill switch（多模态总开关、远程 URL 模式与白名单、视觉模型清单、四级限制值）；回滚以配置优先，契约追加字段保持向后兼容，详见 design.md「回滚」。
- 测试栈：各服务沿用 Vitest 与 Fastify inject/临时 HTTP 端口模式，不引入新测试框架；真机项 BLOCKED-ON-E8。
