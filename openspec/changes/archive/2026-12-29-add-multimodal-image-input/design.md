# Design

## Context（现状锚点，行号以 2026-12-28 master 为准，可能漂移，以符号为准）

### 通道二：agy-shell / seat-agent / seat-router

- 静默丢图：`services/agy-shell/src/openai-translate.ts` 的 `textOfContent` 对数组 content 只 `part.text` 取值（约 74-83 行）；`buildRequestMessages` 的 user 分支只 push `{ type: 'text', text }`（约 119-123 行）；`ChatCompletionRequest` 已允许 `content: string | Array<Record<string, unknown>>`，所以请求体能进解析，图片在翻译期消失。
- vendor 图像形态有两层：ACP 线类型 `AcpPromptPart` 已含 `{ type: 'image'; data: string; mimeType: string }`（`src/vendor/types.ts` 约 50-62 行）；DSH `ContentBlock` 的 image 块是 `{ type:'image'; attachment: ImageAttachmentRef; offloaded? }`，`session-sync.ts` 的 `appendBlocksWithImages`（约 336-398 行）经 `ImageBytesLoader` 取字节后 push 内联 ACP image part。POC README 第 69 行明确「image_url 到 DSH ImageBlock 需要 attachment 引用」未接。入站 data URI 没有 attachment，apply 时必须在「构造内存 attachment + loader」与「在翻译/同步层新增内联 image part 直传」两条接缝中选一条，以 harden-agy-runtime 1.4 落盘形态为准并把选择回写本文件。
- 转发链路：seat-agent `validateRoundBody` 只校验 `messages` 是数组（`seat-agent/src/server.ts:142`），转发时 `JSON.stringify({ model, messages: body.messages, ... })` 原样透传（约 373-376 行），Fastify `bodyLimit: 8 MiB`（约 167-171 行）；agy-shell 原生 HTTP 累计 body 超 `MAX_BODY_BYTES = 8 MiB` 即 413 `request_too_large`（`agy-shell/src/server.ts:49,161-163`）。
- seat-router `buildApp` 的 `Fastify({...})` 未设 bodyLimit（`seat-router/src/app.ts:43-47`），为 Fastify 缺省 1 MiB；真实 `/v1/chat/completions` 分发由 add-seat-dispatch 承接，本 change 不抢改。
- 模型目录：`GET /v1/models` 当前输出 `{ object:'model', id, name, context_window }`（`agy-shell/src/server.ts:515-527`），无模态字段；`AgyModelCatalog` 快照条目无视觉能力证据。
- 错误码现状：`shared/contracts/src/error-codes.ts` 非 draft 集合与 `services/seat-router/src/errors.ts` 的 `AppErrorCode` 联合 + `STATUS_BY_CODE` 由 `shared/contracts/test/error-codes.test.ts` 逐项比对；截至本立项时 `image_input_unsupported` 尚未落盘，harden-agy-runtime 任务 1.4/D8 负责转正（400、retry `none`、channel `channel2`）并同步 seat-router。

### 通道一：assistant-adapter

- `protocol/openai-request.ts` 的 `extractMessageText`（99-130 行）对非 text 分片直接 `throw invalidRequest('unsupported content part type: <type>')`；`parseChatRequest` 逐条调用，故图片在解析期得到 400，不是静默丢弃。`test/unit/protocol-openai-request.test.ts:354` 与约 595-602 行钉住该拒绝与错误消息含 `image_url`。
- `buildStreamAssistPayload` 只产出 `{ query: { text }, generationSpec? }`（233-240 行）；上游 `POST /assistants/{id}:streamAssist?alt=sse`（`upstream/client.ts:76`）。仓内没有 streamAssist v1 图像字段的任何录制证据；归档 assistant-adapter spec 明确「不得依赖 v1alpha 专属跳过字段」「不包含 input」。
- 对外错误码当前恒为 `internal_error`（`errors.ts:138` `OUTBOUND_ERROR_CODE`，`toErrorBody` 155-167 行），HTTP 状态按 kind 映射，`invalid_request` 为 400（26-32 行）；detail 构造时统一过 `redactText`。
- `Fastify()` 未设 bodyLimit（`server/app.ts:379`），缺省 1 MiB；`/v1/models` 输出仅 `{ id, object:'model', created, owned_by }`（约 366-370 行），无模态字段；modelMap 是 OpenAI 模型名到 GE modelId 的字符串映射（`config.ts:17,85-90`），无能力元数据。
- 录制夹具目录 `test/fixtures/` 现有 `stream-normal.txt`、`json-full.json`、`bad-json.txt`、`html-error.txt`、`empty.txt`，无图像请求/响应夹具。

### 契约与隐私

- 台账 `ledgerEventSchema` 为按 channel 判别的 strict discriminated union，未知键被 Zod 拒绝；`FORBIDDEN_LEDGER_FIELDS` 列 `employee_email/new_api_token/prompt_text/employee_amount`（`shared/contracts/src/ledger-event.ts:29-34,121-124`）。通道二 `AgyRuntimeEvent`（`agy-shell/src/ledger-sink.ts`）当前无模态字段，映射 `channel2LedgerEventSchema` 时只取固定组。
- 指标必须登记 METRIC_CATALOG（`shared/contracts/src/metrics.ts`，命名 `jupiter_` + snake_case，label 名同样校验）；契约 `test/artifact-drift.test.ts` 要求 `schemas/`、`data/` 与 `npm run gen:artifacts` 生成物逐字节一致。
- 隐私红线（任务书）：台账事件/日志不得存图片字节、URL 签名参数、员工提示正文。现有 `redact.ts` 模式只覆盖凭据（Bearer、ya29、sk-、AIza、PEM 等），不覆盖 data URI 与 URL query，需要在错误消息源头避免拼接原图，而不是依赖事后脱敏。

### E8 边界

Virgo B.3（约 1662-1731 行）是生图/视频**生成**功能账：官方口径图片 Standard 5 张/Plus 10 张每日、视频 2/3 次，阶段一每轮单发（1 图 +1 视频），阶段二边界实验挂起且需单独批准；B.4 是通道一日池口径。本 change 只做图像**输入理解**的工程能力，不执行 B.3 生成实验、不引用其额度数字作为输入限制依据；输入侧真实请求的花费形态（token 还是功能账）本身也是阶段 5 真机观察项，需用户批准。

## Decisions

### D1. 能力归属：新增独立 capability `multimodal-input`，只写 ADDED

本 change 只在 `openspec/changes/add-multimodal-image-input/specs/multimodal-input/spec.md` 写 `## Purpose` + `## ADDED Requirements`（4 条 Requirement、恰好 4 个 `#### Scenario:`）。不写对 `agy-runtime`/`assistant-adapter` 的 MODIFIED delta：harden-agy-runtime 尚未归档，其图像需求不在主 spec 中，MODIFIED 引用会在 strict 校验失败；两通道既有 spec 也未声明图像行为。实现期对两服务代码的修改由本 capability 的需求与 tasks 约束，归档时形成独立主 spec，不替代两通道运行时 spec。

### D2. 归一化模型与代码位置：契约包放唯一纯函数实现，服务只做错误映射

在 `shared/contracts/src/multimodal-input.ts`（新增，框架无关、不 import 任何 service）定义并导出：

- 线输入类型：`OpenAiContentPart = { type: string; text?: unknown; image_url?: unknown; imageUrl?: unknown; ... }`，以 Zod 宽松解析 envelope、手工校验字段，保持与 assistant-adapter 现有「精确点名问题字段」风格一致。
- 归一输出：`NormalizedContentPart = { kind:'text'; text:string } | { kind:'image'; source:'data'; mediaType:ImageMediaType; dataBase64:string; decodedByteLength:number; detail:DetailLevel } | { kind:'image'; source:'remote'; url:URL; detail:DetailLevel }`，外层 `NormalizedMessage { role; parts: NormalizedContentPart[] }` 与 `NormalizedRequest { messages: NormalizedMessage[]; imageCount:number; imageEncodedBytes:number }`。parts 数组即原始顺序，不做跨消息合并。
- 常量：`IMAGE_MEDIA_TYPES = ['image/png','image/jpeg','image/webp','image/gif']`；`DETAIL_LEVELS = ['auto','low','high']`；限制默认值见 D5；拒绝原因枚举 `IMAGE_REJECT_REASONS`（`not_image_part`、`missing_url`、`invalid_url`、`unsupported_mime`、`malformed_data_uri`、`mime_magic_mismatch`、`too_many_images`、`image_too_large`、`total_images_too_large`、`remote_url_disabled`、`remote_host_not_allowed`、`ssrf_blocked`、`remote_fetch_failed`、`remote_content_type_unsupported`、`model_vision_unsupported`、`channel1_unsupported`），全部 snake_case 低基数。
- 纯函数 `normalizeImageParts(content, limits)` 返回判别联合 `{ ok:true; parts } | { ok:false; reason; detail? }`：不抛异常、不做 IO、不拼包含原图的 message；`detail` 只允许放固定枚举或截断后的 MIME/数字（长度上限），从结构上保证错误体不含 data URI/URL 原文。
- 两个服务各自把拒绝结果映射到本服务错误信封：agy-shell 走 `openAiError(res, 400, 'image_input_unsupported', reasonMessage)`；assistant-adapter 扩展 `AdapterError` 支持显式 outbound code（当前恒 `internal_error`），图像类拒绝用 `image_input_unsupported`，HTTP 400，detail 仍过 `redactText`。契约包不依赖服务错误类。

黄金向量放 `shared/contracts/test/multimodal-input.test.ts`：合法向量（字符串 content、text/image_url 交错、`input_image`、驼峰 `imageUrl`、`detail` 缺省）、拒绝向量（每种 reason 至少一条）、隐私向量（断言错误 detail JSON 中不含 base64 段与 URL query 值）。

### D3. 通道二接缝：先复用 harden 翻译入口，内联优先、attachment 方案为备选

harden-agy-runtime 1.4 已收窄为仅接受 data URI 的 `image_url` 最小翻译（远程 http(s) URL 一律 400 `image_input_unsupported`，码由 harden 登记并镜像 seat-router）；本 change 在其上承接远程 URL 抓取 + SSRF 防护与多图。本 change apply 时：

1. 先 rebase 到 harden 合入后的 main，读其最终函数名与块形态，不并行改同一函数。
2. 首选**内联直传**：归一化后的 data 图像直接构造 `AcpPromptPart` 形态 `{ type:'image', data: base64, mimeType }`（该类型已存在），在 `buildRequestMessages`/`buildGenerateOptions` 接缝或 `session-sync` 新增一个「入站内联图像」分支透传，不经过 AttachmentStore；改动控制在新增独立模块 + 少量接线（延续 vendor 修改清单纪律，更新 `src/vendor/` 文件头修改注释）。
3. 若实测/探针表明当前 agy ACP 只接受 DSH attachment 块（`ImageBlock.attachment` + `ImageBytesLoader`），则实现内存 AttachmentStore 适配器（请求级、不持久化），由 loader 返回 `{ base64, mimeType }`；不写磁盘、不接对象存储。
4. 远程 URL 在 proxy-fetch 模式下抓取成功后统一转成 data 内联块，使下游接缝只有一种图像来源。

顺序保真：一个 user 消息内的 text/image parts 按数组顺序映射为同一 `content` 块序列；跨消息保持消息边界（不把多条 user 消息的图片合并）。若 vendor 存在「文本块相邻合并」（`appendTextPart` 会合并相邻 text），图像块作为顺序屏障，合并逻辑不得跨越图像。

### D4. 远程 URL 三模式与 SSRF 责任边界

配置 `AGY_SHELL_IMAGE_REMOTE_URL_MODE`（通道二；通道一探针支持前恒为 `deny`）：

- `deny`（缺省）：只接受 `data:` URI；任何 http/https/其他协议（含 `file:`、`gs:`、`data` 之外）返回 400 `image_input_unsupported`（reason `remote_url_disabled`，reason 与文案归本 change；错误码本体由 harden-agy-runtime 1.4 登记并镜像 seat-router，其 1.4 已收窄为仅 data URI、远程 URL 一律 400 并在 message 注明抓取与 SSRF 防护由本 change 承接）。这是唯一不需要网络出站面与 SSRF 责任的模式，作为生产缺省。
- `allowlist-proxy`：仅允许 `AGY_SHELL_IMAGE_REMOTE_ALLOWED_HOSTS`（逗号分隔精确主机名或 `.example.com` 后缀，不接受裸 IP 段配置）中的 http/https URL；由 agy-shell 新增 `src/image-fetch.ts`（node:dns/promises + node:net + 手写重定向处理，不引入新依赖）抓取：
  1. `new URL()` 解析，拒绝非 http(s)、userinfo、空 host；
  2. DNS 解析主机名得到全部 A/AAAA 记录，**逐个 IP** 过 `isBlockedIp`：环回 `127.0.0.0/8`、`::1`，私网 `10/8`、`172.16/12`、`192.168/16`、`fc00::/7`，链路本地 `169.254/16`（含云元数据 `169.254.169.254`）、`fe80::/10`，`0.0.0.0/8` 与 IPv4 映射 IPv6；
  3. 以「解析后的 IP + Host 头」建连（防 DNS rebinding：抓取全程固定该 IP，不复用二次解析），TLS 校验证书与 SNI/Host 一致；
  4. 手动跟随重定向至多 2 跳，每个 `Location` 重新走解析与 IP 校验，禁止降级到 http 内网；
  5. 响应校验：状态 200、`Content-Type` 主类型为 image 且子类型在白名单、`Content-Length` ≤ 单图上限、流式累计字节超限即销毁连接；整体超时（缺省 5s 连接/10s 总）；
  6. 抓取字节做魔数嗅探（不信任 Content-Type），通过后转 base64 内联，按 data 路径复用大小/MIME 校验。
- `passthrough`（仅在阶段 0/5 探针证明 agy 原生接受 URL 引用后才允许实现，缺省不提供开关值或标记 experimental）：把 URL 原样放入上游图像块。SSRF 责任边界 MUST 写入 README 与本 design：Jupiter 不发起抓取，无法在应用层实施 IP 校验；实际抓取方是 Pod 内 agy 子进程还是 Antigravity 云端决定 SSRF 打击面——若为本地 agy，则可访问 Pod 网络命名空间可达的内网/元数据，必须由 `harden-egress-network` 的 NetworkPolicy/egress 策略与节点元数据防护兜底；签名 URL 会出现在 agy 进程日志与上游侧。未完成该责任确认前不得在生产启用 passthrough。

### D5. 限制值草案（缺省保守，环境变量可调，真机校准归 E8 窗口）

| 限制 | 缺省值 | 配置键（apply 时按各服务前缀定稿） | 拒绝 reason |
|:--|:--|:--|:--|
| 单条请求图片数 | 4 | `*_IMAGE_MAX_COUNT` | `too_many_images` |
| 单图解码字节 | 4 MiB | `*_IMAGE_MAX_BYTES` | `image_too_large` |
| 单请求图片 base64 总字符/编码字节 | 6 MiB | `*_IMAGE_TOTAL_MAX_ENCODED_BYTES` | `total_images_too_large` |
| 请求体硬上限 | 8 MiB（维持现状） | agy/seat-agent 已有；adapter 与 seat-router 对齐到 8 MiB | 传输层 413 `request_too_large`（非图像语义码） |
| data URI MIME | png/jpeg/webp/gif | 常量（契约白名单） | `unsupported_mime` |
| 远程抓取超时/跳数 | 5s/10s/2 跳 | `AGY_SHELL_IMAGE_FETCH_*` | `remote_fetch_failed`/`ssrf_blocked` |

算术核对：8 MiB body 内，6 MiB base64（约解码 4.5 MiB）+ JSON 框架与文本留有约 2 MiB 余量；单图 4 MiB 解码（约 5.33 MiB base64）与总编码 6 MiB 共同生效。adapter 必须把 Fastify `bodyLimit` 从缺省 1 MiB 提到 8 MiB（`ADAPTER_BODY_LIMIT_BYTES`，缺省 8388608，正整数校验），否则多图在 JSON 解析前被框架 413；seat-router 的对齐随 add-seat-dispatch 代理落地，本 change 在 tasks 中以集成测试固定「转发面 bodyLimit ≥ 8 MiB」的要求并在 design 记录依赖，不直接改其调度代码（若 apply 时 add-seat-dispatch 未合并，允许仅做 bodyLimit 一行配置变更并跑 seat-router 全量测试，PR 说明跨 change 协调）。

这些值是工程保守初值，不是上游官方限制：上游真实图片数量/大小/格式上限、是否按 token 计量均为阶段 5 真机观察项，结论回写本 design 与 Virgo，再调缺省值。

### D6. 错误码复用与模态声明

- 图像类语义拒绝统一用 `image_input_unsupported`（harden 转正），HTTP 400、`retry: none`；具体原因放 OpenAI error 对象的 `code` 仍为稳定主码，原因枚举放 `error.param` 或 `error.reason` 扩展字段（apply 时与 seat-router 错误体 schema 核对，优先 `param` 这一 OpenAI 标准字段承载分片索引/原因，不新增第二错误码）。
- 不新造 `image_too_large` HTTP 码：任务书明确超限也归同一契约码；传输层 body 超限的既有 413 `request_too_large` 保留（请求未进入图像校验）。
- 通道一当前对外恒 `internal_error`：本 change 扩展 `AdapterErrorOptions` 增加可选 `outboundCode`（仅限 `AVAILABLE_ERROR_CODES`，模块加载校验纪律不变），图像拒绝传 `image_input_unsupported`，其余错误保持 `internal_error` 零变化；若 harden 最终把该码 channel 标为 `channel2` 而契约一致性测试不限制跨通道使用，则无需改 error-codes 条目；若评审要求 channel 元数据精确，另做一个小契约扩展把单值 `channel` 演进为 `channels` 数组并同步测试，属于本 change 契约任务，不允许复制新码。
- `/v1/models` 追加 `modalities: { input: ['text'] | ['text','image'], output: ['text'] }`（追加字段，旧客户端忽略）。视觉模型来源：
  - 通道二：`AGY_SHELL_VISION_MODELS` 逗号分隔模型 id 白名单（缺省空 = 全部模型按 text-only 保守声明，发图即 `model_vision_unsupported`）；探针/真机确认某模型视觉能力后由部署配置开启；若 vendor 目录后续提供能力字段，再改为目录优先、配置覆盖。
  - 通道一：探针结论为支持前所有模型 `input:['text']`；支持后 `ADAPTER_VISION_MODELS` 显式开启的 modelMap 键声明 image。
- 门控位置在归一化之后、任何上游调用之前；模型不在白名单与模型未授权（`model_not_allowed` 403）是两层：先过 caller 模型授权，再做视觉能力门控。

### D7. 隐私与计量方案

- 不记录原则：错误消息只拼固定 reason 与分片序号（如 `image part #2: unsupported_mime`），不拼 URL/data 原文；`console.*`/logger 调用点 code review 清单列入 tasks；`redact.ts` 不承担图片脱敏（避免正则在超长 base64 上的性能与漏网），源头不拼。
- 台账扩展：`ledger-event.ts` 新增可选字段组（挂在事件顶层或 result 组内，apply 时按生成工件最小 diff 决定）：
  `modality_counts: z.object({ images: z.number().int().nonnegative(), image_format_buckets: z.record(z.enum(['png','jpeg','webp','gif','other']), z.number().int().nonnegative()), image_size_buckets: z.record(z.enum(['lt_100k','100k_1m','1m_4m','gt_4m']), z.number().int().nonnegative()) }).strict().optional()`。
  只存计数桶，不存单图大小精确值、URL、host（host 也可能带标识，远程策略命中只记 reason 与 allowlist 规则 id 序号）。通道二 `AgyRuntimeEvent` 增可选 `modalityCounts`，`toChannel2LedgerEvent` 映射；通道一 `attempt-event.ts` 同构扩展。旧事件无该字段，schema optional 保持兼容；黄金向量含带/不带两组与 strict 拒绝 `image_base64`/`url` 未知键用例；改完跑 `npm run gen:artifacts`。
- 指标：`jupiter_multimodal_images_total` counter，labels 固定为 `channel`（channel1/channel2）、`format`（五桶）、`size_bucket`（四桶）、`result`（accepted/rejected）、`reason`（D2 枚举或 `none`）；每次请求按图片逐张计数，被拒请求对触发拒绝的图片记 rejected + reason；label 值全部来自枚举，禁止 caller 自定义值、URL、字节数。在 METRIC_CATALOG 登记并让 metrics 契约测试通过；agy-shell `metrics.ts` 与 adapter `server/metrics.ts` 各接同一命名（adapter 指标注册风格以其现有注册表为准）。

### D8. 通道一探针计划（任务组 0 的技术细节）

1. 证据先行（零请求）：搜索仓内 `pocs/`、`docs/`、Virgo 与既有 DevTools 导出（用户提供）中 streamAssist 请求体里的图像字段（候选：`query.image`/`query.images`/`query.inlineData`、`query.parts[].inlineData`、顶层 `input`/`contents`、GCS `fileIds`）；检查 assistant-adapter 现有录制夹具与 `upstream/sse-parse.ts` 是否已有可复用字段。
2. 离线夹具：对每个候选字段构造请求体快照（最小 1x1 PNG 的固定 base64 测试向量），新增 `test/fixtures/upstream-image-*.txt/json` 与解析/转换单测；用现有 fake upstream 或 fetch stub 验证 adapter 装配，不发真实网络。
3. 单次批准真机探针（BLOCKED-ON-用户）：用最小合法 PNG（<100 KB）、已授权的一个 GE assistant 与现有凭据，经 adapter（或按批准的直接 curl/python 探针，凭据不落盘）发**一次**请求；记录 HTTP 状态、SSE 首帧、错误体、是否产生 Google 查询/用量；出现条款类 403 立即停止（Virgo 纪律）。探针请求不得携带员工真实图片或提示正文，用固定测试图与中性 prompt（如 “describe this image in one word”）。
4. 结论三选一落盘到本文件新增「探针记录（apply 阶段填写）」节：(a) 支持，记录确切字段形态与夹具名，任务组 3 走实现；(b) 明确不支持（4xx 字段错误且证据充分），走显式降级与文本-only 声明；(c) 证据不足/未获批准，按 (b) 的保守行为上线但标注「探针未完成」，不得宣称支持。
5. 回写 Virgo：apply 阶段在用户确认后把输入侧探针结论追加到 B.3/B.4 相邻位置（输入理解与生成额度分节），立项阶段遵守闸门不改仓外文件。

## 探针记录（apply 阶段填写，2026-12-29 实施会话；同日单发探针后升级）

**结论：(b) 明确不支持——通道一 v1 streamAssist 的 query 面无图像字段，保持 text-only 声明与保守降级（实现不变）。**

- 证据清单（0.1，零请求）：
  - 找到：v1alpha 存在图像路径 `sessions:addContextFile`（上传体 `{fileName, mimeType, fileContents}` → 返回 fileId，assist 体附 `fileIds`），见 `pocs/01-workbuddy-streamassist/scripts/streamassist_proxy.py:288,394`；`docs/superpowers/plans/2026-12-22` 计划文档同证。
  - 找到（反向）：fork 6ba5085 实证 **v1** schema 无 `fileIds` 字段且请求被拒；现行 adapter 只发 `query.text`（`services/assistant-adapter/src/protocol/openai-request.ts` buildStreamAssistPayload）。
  - 未找到：`query.image`/`query.images`/`query.inlineData`、`query.parts[].inlineData`、顶层 `input`/`contents` 在 v1 的任何录制证据。
- 离线夹具（0.2）：六候选形态快照落 `services/assistant-adapter/test/fixtures/streamassist-image-*.json`（合成 1x1 PNG、中性 prompt、零网络），`protocol-openai-request.test.ts` 断言字段形态与降级语义；顶层 `input`/`contents` 被归档 assistant-adapter spec 明确排除，不建快照。
- 真实探针（0.3，2026-12-29 执行，用户已批准）：恰好一次请求直连 streamAssist（同 adapter URL 与三头，凭据=agy 钥匙串令牌仅经环境变量注入），候选形态取 `query.inlineData`（0.2 夹具最标准内联形态，合成 1x1 PNG 70 字节、中性 prompt）。结果=**HTTP 400 INVALID_ARGUMENT「Unknown name \"inlineData\" at 'query': Cannot find field」**，fieldViolations 指向 `query`，错误体无服务条款字样，未产生 Google 查询、零额度消耗。schema 级字段拒绝与 fork 6ba5085 的 fileIds 拒绝互证：v1 Query proto 无图像载体。其余三候选形态（query.image/query.images/parts[].inlineData）按单发纪律未逐一发送，且 0.1 无任何正向证据。
- 与任务组 3 的对应：3.1 支持分支不实施（探针证实不支持）；3.2-3.5 以降级分支完成——图像分片一律 400 `image_input_unsupported`（显式 outboundCode，错误体不含 URL/base64）、`/v1/models` 全模型 `input:['text']`、redaction e2e 覆盖 data URI/签名 URL。结论 (b) 与已上线降级行为一致，无需改码。
- 复探条件：Google 在 v1 assistants 文档化图像字段后，按同纪律单请求复验即可，无需重复取证。
- 待办：用户确认后把本输入侧结论追加回 Virgo E8 附录相邻小节（B.3/B.4 相邻，输入理解与生成额度分节）。

### D9. 测试夹具策略

- 纯单测：契约包归一化/限制/原因枚举；agy 新增 `test/unit/image-normalize.test.ts`、`image-ssrf.test.ts`（注入自定义 DNS 解析函数与本地 http server，覆盖：公网 IP 放行路径用 stub socket 或保留给集成、`127.0.0.1`/`169.254.169.254`/`10.0.0.1`/`[::1]` 拒绝、重定向到内网、重定向超跳、超大 Content-Length、错 Content-Type、chunked 超限）；adapter 扩展 `protocol-openai-request.test.ts`（把现有「一律拒绝」用例按探针结论拆成支持/降级两组）与新增 Fastify inject 用例。
- 集成：agy-shell 沿用 `rounds.test.ts` 的 `startServer` 临时端口 + `test/fixtures/fake-agy.mjs` 模式，扩展 fake-agy 把收到的 image part 写入标记文件/rpc 日志，断言多图顺序与 base64 透传；seat-agent inject 断言多图 messages 经 `/v1/rounds` 原样转发（FakeSeatAgent 模式参考 `seat-router/test/unit/fake-seat-agent.test.ts`）；adapter 用 `test/fixtures/stream-normal.txt` 同风格新增图像 SSE 夹具并跑 `server/app.test.ts`。
- 契约一致性：`shared/contracts` 全量 test（error-codes、artifact-drift、ledger-event、metrics）；seat-router errors 一致性在 harden 合入后必须绿。
- 真机：任务组 5，全部 BLOCKED-ON-E8/用户批准，沿用 add-seat-dispatch 现场窗口与 Virgo 单发纪律。

## Risks（风险与缓解）

- 与 harden-agy-runtime 并行改同一文件（`openai-translate.ts`、`shared/contracts/src/error-codes.ts`、`metrics.ts`）：合并 MUST 串行，harden 任务 1.4 先合，本 change rebase 后复跑两服务与契约全量测试；任务组 1 设显式对齐检查项。
- 上游能力未知：agy 内联图像块是否被真实 agy 接受、streamAssist v1 是否支持图像均未证实。缓解：缺省保守（通道二视觉白名单为空、远程 URL deny；通道一显式拒绝），所有真机动作门控，规格只声明行为契约不谎称上游支持。
- SSRF 绕过：DNS rebinding、重定向、IPv6 映射、十进制/八进制 IP 编码、userinfo 混淆。缓解：用 WHATWG URL 解析 + 解析后 IP 校验 + 固定连接 IP + 逐跳重校验；IP 编码统一经 `net.BlockList`/规范化后判断；测试覆盖编码变体；生产缺省 deny 使该面默认关闭。
- 大 base64 拖垮事件循环/内存：8 MiB body 上限 + 流式累计 + 单图/总量双重限制 + 魔数嗅探在解码后立即校验；远程抓取流式上限；不缓存图片。
- 隐私泄漏到日志/台账：错误消息拼接、fake-agy 夹具、SSE 录制文件可能含真实 base64/签名 URL。缓解：测试只用固定 1x1 合成图；录制夹具入库前脱敏（替换 base64 与 query）；黄金向量断言 strict schema 拒绝原文字段；评审清单 grep `image_url`/`data:image` 日志拼接。
- bodyLimit 调整影响大文本请求：8 MiB 对 adapter 是放宽（1→8），只增不减；seat-router 变更需跑其全量测试确认无回归。
- 契约字段演进：ledger strict schema 与 artifact 生成漂移。缓解：optional 字段 + 黄金向量 + 同一 apply 内 gen:artifacts；error code 不新造。
- 真机烧额度/触发条款 403：所有真实请求集中在任务组 0（一次探针）与组 5（现场窗口），需用户明确批准；出现条款类 403 立即停止，遵守 Virgo 纪律。

## Rollback（回滚，配置优先）

- 总开关：`*_IMAGE_INPUT_ENABLED`（缺省 true）。关闭后通道二回到 harden 后的最小行为或旧文本路径（apply 时定稿：建议关闭时对图片返回 400 而非静默丢图，紧急回滚到旧静默行为需额外显式值 `legacy_drop`，并在响应/日志标 `image_dropped`）；通道一关闭时保持现有 400 拒绝（本就不放行）。
- 远程 URL：`AGY_SHELL_IMAGE_REMOTE_URL_MODE=deny` 即关闭全部出站抓取面，已内联 data URI 不受影响；清空白名单等价。
- 视觉门控：`AGY_SHELL_VISION_MODELS`/`ADAPTER_VISION_MODELS` 置空即全模型 text-only 声明并拒绝图片，不影响文本流量。
- 限制值：各 `*_IMAGE_*` 配置调回缺省；bodyLimit 环境变量调回 1 MiB/8 MiB 原值；契约新增 optional 字段与指标/错误码为追加项，回滚代码后保留不影响旧版服务（error code 条目保留）。
- 数据：本 change 不做数据库 schema 迁移、不落地图片，无数据回滚负担；台账新字段若已被消费端读取，回滚前确认消费端忽略缺失（optional 设计保证）。
