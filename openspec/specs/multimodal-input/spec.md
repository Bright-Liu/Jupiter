# multimodal-input Specification

## Purpose
为 Jupiter 两条模型通道提供统一的图像输入理解契约：把 OpenAI Chat Completions 的多模态 content parts 归一化为保留顺序的图像块，实施 data URI 校验、数量与体积限制、远程 URL 的 SSRF 安全策略、模型视觉能力门控与通道一显式降级，并保证图片字节、签名 URL 与提示正文不进入日志台账，计量只保留低基数计数。图片与视频生成、音频输入、文件上传不在本能力范围。

## Requirements

### Requirement: 多模态内容归一化与顺序保真

系统 SHALL 在两通道共用同一归一化模型，把 user 消息 content parts（`text`、`image_url`，兼容 `input_image` 与驼峰 `imageUrl`）解析为保留原始交错顺序的有序文本/图像 part 序列。多图与图文顺序 MUST NOT 被重排、合并或仅拼接文本而丢弃图片。data URI SHALL 校验白名单 MIME（image/png、image/jpeg、image/webp、image/gif）、base64 完整性与解码魔数；`detail`（auto/low/high）SHALL 按上游能力矩阵映射，非法枚举在调用上游前返回 400 `image_input_unsupported`。

#### Scenario: 多图交错顺序保真与合法 data URI 校验

- **WHEN** 一个 user 消息的 content 数组按「文本一、图片一、文本二、图片二」交错排列，两张图均为白名单 MIME 的合法 data URI，`detail` 分别为 high 与缺省
- **THEN** 归一化输出保持四个 part 的原始顺序与数量，两个图片 part 携带解码字节与 MIME，文本逐字保留，high 按能力矩阵映射且缺省回落 auto；顺序与字段由纯函数单测逐字段断言，畸形 base64、魔数不符或非法 detail 在同一归一化步骤被拒为 400 `image_input_unsupported` 而非丢图

### Requirement: 输入限制与远程 URL SSRF 防护

系统 SHALL 实施可配置的图片数量、单图字节、图片总编码字节与请求体上限（缺省值在 design.md 钉死并与各跳 bodyLimit 对齐）；超限、空图、不支持 MIME、畸形 data URI MUST 返回 400 `image_input_unsupported` 与固定低基数原因码，MUST NOT 静默丢图。远程 http(s) URL 缺省 MUST 拒绝（仅允许 `data:` URI）；显式启用主机白名单代理抓取时 SHALL 防 SSRF：拒绝环回、私网、链路本地与云元数据地址（含 169.254.169.254），逐跳校验重定向目标，并校验 Content-Type、大小与超时；若采用 URL 透传，design.md MUST 写清 SSRF 责任边界。

#### Scenario: 超限格式拒绝与远程 URL 默认拒绝及白名单抓取

- **WHEN** 请求出现超数量、超单图/总体/请求体上限、非白名单 MIME 或畸形 data URI，或在默认策略下携带 http(s) 图片 URL；以及白名单代理模式下 URL 解析到内网/元数据地址、重定向跳入内网、响应类型非法或超过大小/跳数限制
- **THEN** 第一类请求在调用上游前得到 400 `image_input_unsupported` 与固定原因码且不丢图；默认策略的远程 URL 得到同一错误码（原因 `remote_url_disabled`）；白名单抓取命中 SSRF 或响应校验时拒绝并计 `ssrf_blocked` 等低基数原因，公网合法图片经 IP 校验、类型与大小检查后内联为图像块

### Requirement: 视觉能力声明与通道一显式降级

`GET /v1/models` SHALL 以追加的 `modalities.input/output` 数组声明模型模态，契约扩展经 shared/contracts 评审。向未声明 image 输入模态的已授权模型发送图片时，系统 MUST 在调用上游前返回 400 `image_input_unsupported`（原因 `model_vision_unsupported`），纯文本请求不受影响。通道一 streamAssist v1 是否支持内联图像为探针未知项：获批准探针证明支持前，规格与能力声明 MUST NOT 谎称支持；探针证明不支持或未完成时，assistant-adapter SHALL 对图片 part 返回明确 400 错误而非剥离后按纯文本成功，并标注通道一文本-only。

#### Scenario: 无视觉能力模型拒绝与通道一文本-only 显式错误

- **WHEN** 图片被发送给 `modalities.input` 不含 image 的已授权模型，或通道一在探针结论为不支持、证据不足或获批准探针尚未完成时收到图片 part
- **THEN** 通道二在调用 agy 前返回 400 `image_input_unsupported` 与 `model_vision_unsupported`，同模型纯文本请求照常；通道一返回点名图片分片的 400 错误且上游 fetch 零调用（不得剥离图片后返回纯文本成功），其 `/v1/models` 模型对象与接入文档标注通道一仅支持 text

### Requirement: 图片隐私最小化与低基数模态计量

图片字节、data URI 全文、远程 URL 的签名参数（query/fragment）与员工提示正文 MUST NOT 进入日志、错误消息、台账事件与指标标签。台账新增 `modality_counts` 字段时 SHALL 走 shared/contracts 严格 schema 扩展、黄金向量与 `npm run gen:artifacts` 生成工件，字段只含图片数与格式/大小桶计数。可观测性 SHALL 只记录低基数模态指标 `jupiter_multimodal_images_total`，labels 限定为 channel、format、size_bucket、result、reason 固定枚举，MUST NOT 含 URL、精确字节、base64 或提示片段；指标名 MUST 登记进 METRIC_CATALOG。

#### Scenario: 图片内容不入日志台账且模态计量低基数

- **WHEN** 系统处理含合法 data URI 与带签名参数远程 URL 的多模态请求（覆盖成功与被拒路径），并写出错误体、日志、台账事件与指标
- **THEN** 错误体、日志与台账事件中不出现 base64 字节、URL query/fragment 签名与提示正文，strict 台账 schema 拒绝任何图片原文未知键；台账 `modality_counts` 与指标样本只携带通道、格式桶、大小桶、result、reason 枚举值，契约黄金向量与 artifact-drift 测试通过
