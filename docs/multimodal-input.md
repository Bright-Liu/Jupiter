# 多模态图像输入接入说明

两条模型通道的图像输入（「输入理解」，非图像生成）接入口径。契约与实现细节见 OpenSpec change `add-multimodal-image-input` 的 design.md。

## 通道现状（结论先行）

- 通道二（New API → seat-router → seat-agent → agy-shell → agy）已支持图像输入理解：仅接受 data URI 内联图，多图与图文交错保序。
- 通道一（New API → assistant-adapter → GE streamAssist v1）为 text-only：真实协议探针未获批准（design.md「探针记录」结论 (c)），图像分片一律 400 拒绝，不会剥离图片后按纯文本成功。
- 两通道 `GET /v1/models` 的模型对象均追加 `modalities: { input: [...], output: ['text'] }` 字段。客户端应以该字段判断能否发图，不要按模型名猜测。

## 模型模态对照

| 通道 | modalities.input 来源 | 当前缺省 |
|:--|:--|:--|
| 通道二 | 环境变量 `AGY_SHELL_VISION_MODELS`（逗号分隔模型 id 白名单） | 空 = 全部模型 `['text']`，发图即 400 |
| 通道一 | 固定 `['text']` | 探针批准并证实支持后才可能放开 |

- 通道二要开放某模型的视觉能力，在 agy-shell 部署配置把模型 id 加入 `AGY_SHELL_VISION_MODELS` 并重启。模型必须先过调用方授权（model_not_allowed 403 那层），再做视觉门控。
- 通道一对应变量 `ADAPTER_VISION_MODELS` 已存在，但在探针证实支持前不要配置，配置了也会被归一化拒绝挡下。

## 请求形态（两通道一致）

客户端按 OpenAI Chat Completions 的多模态 content parts 发送：

```json
{
  "model": "<模型名>",
  "messages": [
    {
      "role": "user",
      "content": [
        { "type": "text", "text": "描述这张图" },
        { "type": "image_url", "image_url": { "url": "data:image/png;base64,<base64>", "detail": "auto" } }
      ]
    }
  ]
}
```

- 图片只接受 `data:` URI，MIME 白名单：`image/png`、`image/jpeg`、`image/webp`、`image/gif`。base64 会做解码魔数校验，伪造 Content-Type 的图会被拒。
- `detail` 取值 `auto` / `low` / `high`，可省略（缺省 auto）。
- 兼容形态：`input_image` 分片类型、驼峰 `imageUrl` 字段、`image_url` 直接写字符串 URL，都能被归一化识别。
- 一个消息内的文本与图片按数组顺序保真；多条消息的图片不跨消息合并。服务端不会重排或丢图，校验失败整体 400。

## 限制值（通道二缺省，环境变量可调）

| 限制 | 缺省值 | 环境变量 | 超限行为 |
|:--|:--|:--|:--|
| 单请求图片数 | 4 | `AGY_SHELL_IMAGE_MAX_COUNT` | 400 `image_input_unsupported` |
| 单图解码字节 | 4 MiB | `AGY_SHELL_IMAGE_MAX_BYTES` | 同上 |
| 单请求图片 base64 总量 | 6 MiB | `AGY_SHELL_IMAGE_TOTAL_MAX_ENCODED_BYTES` | 同上 |
| 请求体硬上限 | 8 MiB | agy-shell/seat-agent 固定；通道一 `ADAPTER_BODY_LIMIT_BYTES`（缺省 8388608） | 413 `request_too_large` |

- 总开关 `AGY_SHELL_IMAGE_INPUT_ENABLED`（缺省 true），置 false 后图片请求返回 400 而非静默丢图。
- 这些是工程保守初值，不是上游官方上限；实测校准归真机窗口（tasks 5.1）。
- 已知跳点：seat-router 当前 Fastify bodyLimit 缺省 1 MiB，其真实分发代理由 add-seat-dispatch 落地时对齐到 8 MiB。经 seat-router 转发的多图请求在此之前可能提前 413。

## 远程图片 URL 策略（通道二）

- 缺省 `AGY_SHELL_IMAGE_REMOTE_URL_MODE=deny`：只接受 data URI。http(s) 图片 URL 返回 400 `image_input_unsupported`（message 注明 remote_url_disabled 语义）。
- `allowlist-proxy` 模式：配置 `AGY_SHELL_IMAGE_REMOTE_ALLOWED_HOSTS`（逗号分隔精确主机或 `.example.com` 后缀）后，agy-shell 代为抓取远程图并内联。抓取内置 SSRF 防护：拒环回/私网/链路本地/云元数据地址（含 169.254.169.254）、DNS 解析后逐 IP 校验并固定建连、重定向逐跳复检（≤ `AGY_SHELL_IMAGE_FETCH_MAX_REDIRECT_HOPS` 缺省 2）、校验 Content-Type 与大小、超时（连接 5s / 总 10s，两个 `AGY_SHELL_IMAGE_FETCH_*` 变量可调）。
- `passthrough` 模式未启用：agy 原生取 URL 的 SSRF 责任边界未经确认，不得在生产配置。
- 错误体形态：`{"error":{"message","type","code"}}`，`code` 恒为稳定码 `image_input_unsupported`（HTTP 400，不重试），具体原因以固定文案写在 message（含分片序号），不含 URL、base64 与提示正文。

## New API 渠道配置

- 渠道类型用 OpenAI 类型（请求体透传）：`image_url` content parts 随 `messages` 原样到后端，渠道层无需感知多模态。文本请求路径已实测（dsh → New API 渠道「璇助理」→ 通道一）；图像分片透传与多图对话在真机窗口（tasks 5.1）验收，本文先给配置口径。
- 模型重命名规则不变：客户端请求的模型名经渠道映射到后端模型，视觉判断以后端 `/v1/models` 的 `modalities` 为准。
- 渠道侧待验证项：vision 内容透传在真机窗口（tasks 5.1）与多图对话一起验收，本文先给配置口径。

## 隐私红线

- 图片字节、data URI 全文、远程 URL 的签名参数（query/fragment）、员工提示正文不进日志、错误消息、台账事件与指标标签。
- 台账事件只有可选 `modality_counts` 计数桶（图片数、格式桶、大小桶），strict schema 拒绝任何图片原文键。
- 指标 `jupiter_multimodal_images_total` 的 labels 限定为 `channel`、`format`、`size_bucket`、`result`、`reason` 固定枚举。
