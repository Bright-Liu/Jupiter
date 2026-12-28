/**
 * 多模态输入归一化（add-multimodal-image-input design D2）。
 *
 * 契约包唯一纯函数实现：宽解析 envelope、手工校验字段（与 assistant-adapter
 * 「精确点名问题字段」风格一致），产出判别联合。本模块框架无关、不做 IO、
 * 不抛异常；拒绝结果从结构上保证错误 detail 不含 data URI/URL 原文
 * （只允许固定枚举与截断后的 MIME/数字），原图内容永不进入错误路径。
 */

import { z } from 'zod';

/** data URI 白名单 MIME（design D5：png/jpeg/webp/gif，常量非配置）。 */
export const IMAGE_MEDIA_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const;
export type ImageMediaType = (typeof IMAGE_MEDIA_TYPES)[number];

/** OpenAI 兼容 detail 层级。 */
export const DETAIL_LEVELS = ['auto', 'low', 'high'] as const;
export type DetailLevel = (typeof DETAIL_LEVELS)[number];

/** 台账格式桶（D7）：五种取值，other 兜底未知 MIME。 */
export const IMAGE_FORMAT_BUCKETS = ['png', 'jpeg', 'webp', 'gif', 'other'] as const;
export type ImageFormatBucket = (typeof IMAGE_FORMAT_BUCKETS)[number];

/** 台账大小桶（D7）：按解码字节分四档。 */
export const IMAGE_SIZE_BUCKETS = ['lt_100k', '100k_1m', '1m_4m', 'gt_4m'] as const;
export type ImageSizeBucket = (typeof IMAGE_SIZE_BUCKETS)[number];

/** 限制缺省值（design D5）：4 张、单图解码 4 MiB、单请求编码总量 6 MiB。 */
export const DEFAULT_IMAGE_MAX_COUNT = 4;
export const DEFAULT_IMAGE_MAX_BYTES = 4 * 1024 * 1024;
export const DEFAULT_IMAGE_TOTAL_MAX_ENCODED_BYTES = 6 * 1024 * 1024;

/** 远程 URL 模式（design D4）：deny 是生产缺省；passthrough 未经探针证实不得启用。 */
export const REMOTE_URL_MODES = ['deny', 'allowlist-proxy'] as const;
export type RemoteUrlMode = (typeof REMOTE_URL_MODES)[number];

/** 拒绝原因枚举（design D2，snake_case 低基数；fetch 期原因由服务侧产生）。 */
export const IMAGE_REJECT_REASONS = [
  'not_image_part',
  'missing_url',
  'invalid_url',
  'unsupported_mime',
  'malformed_data_uri',
  'mime_magic_mismatch',
  'too_many_images',
  'image_too_large',
  'total_images_too_large',
  'remote_url_disabled',
  'remote_host_not_allowed',
  'ssrf_blocked',
  'remote_fetch_failed',
  'remote_content_type_unsupported',
  'model_vision_unsupported',
  'channel1_unsupported',
] as const;
export type ImageRejectReason = (typeof IMAGE_REJECT_REASONS)[number];

/** 归一化限制（D5）。服务从各自配置键构造；契约缺省即保守值。 */
export interface NormalizeImageLimits {
  maxImages: number;
  /** 单图解码后字节上限。 */
  maxImageBytes: number;
  /** 单请求全部图片 base64 编码字符总量上限。 */
  maxTotalEncodedBytes: number;
  remoteUrlMode: RemoteUrlMode;
  /** allowlist-proxy 模式的主机白名单：精确主机名或 `.example.com` 后缀。 */
  remoteAllowedHosts: readonly string[];
}

/** 缺省限制：deny 模式、空白名单。 */
export const DEFAULT_NORMALIZE_LIMITS: NormalizeImageLimits = {
  maxImages: DEFAULT_IMAGE_MAX_COUNT,
  maxImageBytes: DEFAULT_IMAGE_MAX_BYTES,
  maxTotalEncodedBytes: DEFAULT_IMAGE_TOTAL_MAX_ENCODED_BYTES,
  remoteUrlMode: 'deny',
  remoteAllowedHosts: [],
};

/** 归一图像 part：data（base64 已校验魔数）| remote（仅记录 URL 对象，抓取归服务侧）。 */
export type NormalizedContentPart =
  | { kind: 'text'; text: string }
  | {
      kind: 'image';
      source: 'data';
      mediaType: ImageMediaType;
      dataBase64: string;
      decodedByteLength: number;
      detail: DetailLevel;
    }
  | { kind: 'image'; source: 'remote'; url: URL; detail: DetailLevel };

export interface NormalizedMessage {
  role: string;
  parts: NormalizedContentPart[];
}

export interface NormalizedRequest {
  messages: NormalizedMessage[];
  imageCount: number;
  /** 全部 data 图像 base64 字符总量（remote 不计入，抓取后才转 data）。 */
  imageEncodedBytes: number;
}

/** 拒绝结果 detail：只含分片序号与截断后的 MIME/数字，绝不含原文。 */
export interface ImageRejectDetail {
  index: number;
  mime?: string;
  byteLength?: number;
}

export type NormalizeImageResult =
  | { ok: true; parts: NormalizedContentPart[]; imageCount: number; imageEncodedBytes: number }
  | { ok: false; reason: ImageRejectReason; detail?: ImageRejectDetail };

/** content part 宽解析 envelope：字段值手工校验，未知键保留但不使用。 */
export const openAiContentPartSchema = z
  .object({
    type: z.string(),
    text: z.unknown().optional(),
    image_url: z.unknown().optional(),
    imageUrl: z.unknown().optional(),
    url: z.unknown().optional(),
    detail: z.unknown().optional(),
  })
  .passthrough();
export type OpenAiContentPart = z.infer<typeof openAiContentPartSchema>;

/** content 宽解析：字符串 | part 数组；其余形态按 not_image_part 拒绝。 */
export const openAiContentSchema = z.union([z.string(), z.array(openAiContentPartSchema)]);

/** 各白名单 MIME 的魔数（解码后逐字节比对，不信任 data URI 头声明的 MIME）。 */
const MAGIC_SIGNATURES: ReadonlyArray<{ mime: ImageMediaType; bytes: number[] }> = [
  { mime: 'image/png', bytes: [0x89, 0x50, 0x4e, 0x47] },
  { mime: 'image/jpeg', bytes: [0xff, 0xd8, 0xff] },
  { mime: 'image/gif', bytes: [0x47, 0x49, 0x46, 0x38] }, // GIF8（87a/89a 共用前缀）
];

/** WEBP 魔数：RIFF....WEBP（偏移 0-3 与 8-11）。 */
function looksLikeWebp(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  );
}

/** 魔数嗅探：返回命中的白名单 MIME；无命中返回 undefined。 */
export function sniffImageMime(bytes: Uint8Array): ImageMediaType | undefined {
  if (looksLikeWebp(bytes)) return 'image/webp';
  for (const sig of MAGIC_SIGNATURES) {
    if (sig.bytes.every((byte, index) => bytes[index] === byte)) return sig.mime;
  }
  return undefined;
}

/** detail 校验：缺省 auto；非枚举字符串按非法 part 拒绝（detail 只回分片序号）。 */
function detailLevelOf(raw: unknown, index: number): DetailLevel | { fail: ImageRejectReason } {
  if (raw === undefined) return 'auto';
  if (typeof raw === 'string' && (DETAIL_LEVELS as readonly string[]).includes(raw)) {
    return raw as DetailLevel;
  }
  return { fail: 'not_image_part' };
}

function reject(index: number, reason: ImageRejectReason, extra?: Partial<ImageRejectDetail>) {
  return { ok: false as const, reason, detail: { index, ...extra } };
}

/** data URI 解析：`data:<mime>;base64,<b64>`；MIME 白名单、base64 可解码、魔数一致三关。 */
function parseDataUri(
  raw: string,
): { mime: ImageMediaType; base64: string; decoded: Uint8Array } | { fail: ImageRejectReason } {
  const match = /^data:([a-z]+\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/i.exec(raw);
  if (match === null) return { fail: 'malformed_data_uri' };
  const mime = match[1]?.toLowerCase() as ImageMediaType;
  if (!(IMAGE_MEDIA_TYPES as readonly string[]).includes(mime)) {
    return { fail: 'unsupported_mime' };
  }
  const base64 = match[2] ?? '';
  const decoded = Buffer.from(base64, 'base64');
  if (decoded.length === 0) return { fail: 'malformed_data_uri' };
  const sniffed = sniffImageMime(new Uint8Array(decoded));
  if (sniffed === undefined || sniffed !== mime) return { fail: 'mime_magic_mismatch' };
  return { mime, base64, decoded: new Uint8Array(decoded) };
}

/** allowlist 主机匹配：精确主机名或 `.example.com` 后缀；大小写不敏感，裸 IP 不接受。 */
function hostAllowed(hostname: string, allowlist: readonly string[]): boolean {
  const host = hostname.toLowerCase();
  return allowlist.some((entry) => {
    const rule = entry.trim().toLowerCase();
    if (rule === '') return false;
    return rule.startsWith('.') ? host.endsWith(rule) : host === rule;
  });
}

/** 单个图像 part 的归一化（mode 与白名单预检在此；DNS/SSRF 实防与抓取归服务侧）。 */
function normalizeImagePart(
  urlRaw: unknown,
  detailRaw: unknown,
  index: number,
  limits: NormalizeImageLimits,
): NormalizedContentPart | { reject: ReturnType<typeof reject> } {
  const detail = detailLevelOf(
    detailRaw !== undefined
      ? detailRaw
      : typeof urlRaw === 'object' && urlRaw !== null
        ? (urlRaw as { detail?: unknown }).detail
        : undefined,
    index,
  );
  if (typeof detail !== 'string') return { reject: reject(index, detail.fail) };

  let urlString: string | undefined;
  if (typeof urlRaw === 'string') {
    urlString = urlRaw;
  } else if (
    typeof urlRaw === 'object' &&
    urlRaw !== null &&
    typeof (urlRaw as { url?: unknown }).url === 'string'
  ) {
    urlString = (urlRaw as { url: string }).url;
  }
  if (urlString === undefined || urlString.trim() === '') {
    return { reject: reject(index, 'missing_url') };
  }

  if (urlString.startsWith('data:')) {
    const parsed = parseDataUri(urlString);
    if ('fail' in parsed) return { reject: reject(index, parsed.fail) };
    if (parsed.decoded.byteLength > limits.maxImageBytes) {
      return { reject: reject(index, 'image_too_large', { byteLength: parsed.decoded.byteLength }) };
    }
    return {
      kind: 'image',
      source: 'data',
      mediaType: parsed.mime,
      dataBase64: parsed.base64,
      decodedByteLength: parsed.decoded.byteLength,
      detail,
    };
  }

  // 非 data URI 一律按 remote 处理：deny 直接拒；allowlist-proxy 只做主机白名单
  // 预检（DNS 解析、逐跳 IP 校验、抓取与魔数复验由服务侧 image-fetch 模块负责）。
  if (limits.remoteUrlMode === 'deny') {
    return { reject: reject(index, 'remote_url_disabled') };
  }
  let url: URL;
  try {
    url = new URL(urlString);
  } catch {
    return { reject: reject(index, 'invalid_url') };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { reject: reject(index, 'invalid_url') };
  }
  if (!hostAllowed(url.hostname, limits.remoteAllowedHosts)) {
    return { reject: reject(index, 'remote_host_not_allowed') };
  }
  return { kind: 'image', source: 'remote', url, detail };
}

/**
 * 归一化单条消息 content（design D2 纯函数）：
 * - content 为字符串 → 单 text part；
 * - content 为数组 → text/image_url/imageUrl/input_image 按原始顺序归一，
 *   其余类型与畸形结构按 not_image_part 拒绝；
 * - 任一 part 拒绝即整体拒绝（fail fast，返回 reason 与分片序号）。
 */
export function normalizeImageParts(
  content: unknown,
  limits: Partial<NormalizeImageLimits> = {},
): NormalizeImageResult {
  const effective: NormalizeImageLimits = { ...DEFAULT_NORMALIZE_LIMITS, ...limits };
  const parsed = openAiContentSchema.safeParse(content);
  if (!parsed.success) {
    return { ok: false, reason: 'not_image_part', detail: { index: 0 } };
  }

  const parts: NormalizedContentPart[] = [];
  let imageCount = 0;
  let imageEncodedBytes = 0;
  const rawParts: OpenAiContentPart[] =
    typeof parsed.data === 'string' ? [{ type: 'text', text: parsed.data }] : parsed.data;

  for (let index = 0; index < rawParts.length; index += 1) {
    const part = rawParts[index];
    if (part === undefined) return reject(index, 'not_image_part');
    if (part.type === 'text') {
      if (typeof part.text !== 'string') return reject(index, 'not_image_part');
      parts.push({ kind: 'text', text: part.text });
      continue;
    }
    if (part.type !== 'image_url' && part.type !== 'input_image' && part.type !== 'imageUrl') {
      return reject(index, 'not_image_part');
    }
    if (imageCount >= effective.maxImages) {
      return reject(index, 'too_many_images');
    }
    const urlRaw = part.image_url ?? part.imageUrl ?? part.url;
    const normalized = normalizeImagePart(urlRaw, part.detail, index, effective);
    if ('reject' in normalized) return normalized.reject;
    parts.push(normalized);
    imageCount += 1;
    if (normalized.kind === 'image' && normalized.source === 'data') {
      imageEncodedBytes += normalized.dataBase64.length;
      if (imageEncodedBytes > effective.maxTotalEncodedBytes) {
        return reject(index, 'total_images_too_large', { byteLength: imageEncodedBytes });
      }
    }
  }

  return { ok: true, parts, imageCount, imageEncodedBytes };
}

/**
 * 归一化完整请求消息数组：逐消息调用 normalizeImageParts 并保留消息边界
 * （design D3：不跨消息合并）。任一消息拒绝即整体拒绝。
 */
export function normalizeRequestContent(
  messages: ReadonlyArray<{ role?: unknown; content?: unknown }>,
  limits: Partial<NormalizeImageLimits> = {},
): { ok: true; request: NormalizedRequest } | { ok: false; reason: ImageRejectReason; detail?: ImageRejectDetail } {
  const effective: NormalizeImageLimits = { ...DEFAULT_NORMALIZE_LIMITS, ...limits };
  const normalizedMessages: NormalizedMessage[] = [];
  let imageCount = 0;
  let imageEncodedBytes = 0;

  for (const message of messages) {
    const role = typeof message.role === 'string' ? message.role : 'unknown';
    const result = normalizeImageParts(message.content, effective);
    if (!result.ok) return result;
    normalizedMessages.push({ role, parts: result.parts });
    imageCount += result.imageCount;
    imageEncodedBytes += result.imageEncodedBytes;
  }

  return {
    ok: true,
    request: { messages: normalizedMessages, imageCount, imageEncodedBytes },
  };
}

/** 桶记录：键必须落在枚举内（等价 strict），值非负整数；允许缺桶（无该类图片不写键）。 */
function bucketRecord<K extends readonly [string, ...string[]]>(keys: K) {
  return z
    .record(z.string(), z.number().int().nonnegative())
    .refine((obj) => Object.keys(obj).every((key) => (keys as readonly string[]).includes(key)), {
      message: '桶名不在枚举内',
    });
}

/** 台账 modality_counts（design D7）：只存计数桶，未知键（如 image_base64/url）一律拒绝。 */
export const modalityCountsSchema = z
  .object({
    images: z.number().int().nonnegative(),
    image_format_buckets: bucketRecord(IMAGE_FORMAT_BUCKETS),
    image_size_buckets: bucketRecord(IMAGE_SIZE_BUCKETS),
  })
  .strict();
export type ModalityCounts = z.infer<typeof modalityCountsSchema>;

/** 按解码字节落大小桶（D7 四档）。 */
export function imageSizeBucketOf(decodedByteLength: number): ImageSizeBucket {
  if (decodedByteLength < 100 * 1024) return 'lt_100k';
  if (decodedByteLength <= 1024 * 1024) return '100k_1m';
  if (decodedByteLength <= 4 * 1024 * 1024) return '1m_4m';
  return 'gt_4m';
}

/** 按 MIME 落格式桶（白名单外归 other）。 */
export function imageFormatBucketOf(mediaType: string): ImageFormatBucket {
  const hit = (IMAGE_FORMAT_BUCKETS as readonly string[]).find(
    (bucket) => bucket !== 'other' && mediaType === `image/${bucket}`,
  );
  return (hit as ImageFormatBucket | undefined) ?? 'other';
}

/**
 * 从归一结果构造 modality_counts（design D7 计量口径）：
 * 只统计 data 图像（remote 抓取成功转 data 后再计），rejected 图片由服务侧
 * 以 result=rejected + reason 单独计数，不进本对象。
 */
export function buildModalityCounts(parts: ReadonlyArray<NormalizedContentPart>): ModalityCounts {
  const counts: ModalityCounts = {
    images: 0,
    image_format_buckets: {} as Record<ImageFormatBucket, number>,
    image_size_buckets: {} as Record<ImageSizeBucket, number>,
  };
  for (const part of parts) {
    if (part.kind !== 'image' || part.source !== 'data') continue;
    counts.images += 1;
    const format = imageFormatBucketOf(part.mediaType);
    counts.image_format_buckets[format] = (counts.image_format_buckets[format] ?? 0) + 1;
    const size = imageSizeBucketOf(part.decodedByteLength);
    counts.image_size_buckets[size] = (counts.image_size_buckets[size] ?? 0) + 1;
  }
  return counts;
}
