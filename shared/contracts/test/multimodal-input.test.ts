/**
 * multimodal-input 黄金向量（add-multimodal-image-input tasks 1.3）。
 *
 * 覆盖：字符串 content、text/image 交错多图顺序、两种 image part 形态、
 * input_image 与驼峰 imageUrl、detail 缺省/非法、data URI 四白名单 MIME、
 * 畸形 base64、魔数不符、超数量/单图/总量、远程 URL 缺省拒绝。
 * 每条拒绝断言稳定 reason 且错误 detail 不含输入原文（隐私红线）。
 */
import { describe, expect, it } from 'vitest';

import {
  buildModalityCounts,
  DETAIL_LEVELS,
  IMAGE_MEDIA_TYPES,
  IMAGE_REJECT_REASONS,
  normalizeImageParts,
  normalizeRequestContent,
  type NormalizeImageLimits,
} from '../src/multimodal-input.js';

/** 1x1 PNG 的固定合成 base64（非真实图片，测试专用）。 */
const PNG_1PX_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const PNG_DATA_URI = `data:image/png;base64,${PNG_1PX_BASE64}`;

const LIMITS: Partial<NormalizeImageLimits> = {
  maxImages: 4,
  maxImageBytes: 4 * 1024 * 1024,
  maxTotalEncodedBytes: 6 * 1024 * 1024,
};

describe('normalizeImageParts: 合法向量', () => {
  it('字符串 content 归一为单 text part', () => {
    const result = normalizeImageParts('hello', LIMITS);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.parts).toEqual([{ kind: 'text', text: 'hello' }]);
    expect(result.imageCount).toBe(0);
    expect(result.imageEncodedBytes).toBe(0);
  });

  it('text 与 image_url 交错多图保持原始顺序', () => {
    const result = normalizeImageParts(
      [
        { type: 'text', text: 'look at this' },
        { type: 'image_url', image_url: PNG_DATA_URI },
        { type: 'text', text: 'and this' },
        { type: 'image_url', image_url: PNG_DATA_URI },
      ],
      LIMITS,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.parts.map((p) => (p.kind === 'text' ? `t:${p.text}` : 'img'))).toEqual([
      't:look at this',
      'img',
      't:and this',
      'img',
    ]);
    expect(result.imageCount).toBe(2);
    expect(result.imageEncodedBytes).toBe(PNG_1PX_BASE64.length * 2);
  });

  it('image_url 对象形态 {url, detail} 与字符串形态同 URL 语义，detail 取嵌套值', () => {
    const object = normalizeImageParts(
      [{ type: 'image_url', image_url: { url: PNG_DATA_URI, detail: 'high' } }],
      LIMITS,
    );
    const string = normalizeImageParts([{ type: 'image_url', image_url: PNG_DATA_URI }], LIMITS);
    expect(object.ok).toBe(true);
    expect(string.ok).toBe(true);
    if (object.ok && string.ok) {
      expect(object.parts[0]).toMatchObject({ detail: 'high', mediaType: 'image/png' });
      expect(string.parts[0]).toMatchObject({ detail: 'auto', mediaType: 'image/png' });
      if (object.parts[0].kind === 'image' && string.parts[0].kind === 'image') {
        expect(object.parts[0].dataBase64).toBe(string.parts[0].dataBase64);
        expect(object.parts[0].decodedByteLength).toBe(string.parts[0].decodedByteLength);
      }
    }
  });

  it('input_image 类型与驼峰 imageUrl 键均接受', () => {
    const inputImage = normalizeImageParts([{ type: 'input_image', image_url: PNG_DATA_URI }], LIMITS);
    const camel = normalizeImageParts([{ type: 'image_url', imageUrl: PNG_DATA_URI }], LIMITS);
    expect(inputImage.ok).toBe(true);
    expect(camel.ok).toBe(true);
    if (inputImage.ok && camel.ok) {
      expect(inputImage.parts).toEqual(camel.parts);
    }
  });

  it('detail 缺省为 auto；四白名单 MIME 均通过', () => {
    const missing = normalizeImageParts([{ type: 'image_url', image_url: PNG_DATA_URI }], LIMITS);
    expect(missing.ok).toBe(true);
    if (missing.ok && missing.parts[0].kind === 'image') {
      expect(missing.parts[0].detail).toBe('auto');
      expect(DETAIL_LEVELS).toContain(missing.parts[0].detail);
    }
    // 四种 MIME 各构造一个最小合法 data URI（魔数匹配）。
    const samples: Record<string, string> = {
      'image/png': PNG_DATA_URI,
      'image/jpeg': 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAA',
      'image/gif': 'data:image/gif;base64,R0lGODlhAQABAAAAACw=',
      'image/webp': 'data:image/webp;base64,UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGI',
    };
    for (const [mime, uri] of Object.entries(samples)) {
      const result = normalizeImageParts([{ type: 'image_url', image_url: uri }], LIMITS);
      expect(result.ok, mime).toBe(true);
      if (result.ok && result.parts[0].kind === 'image') {
        expect(result.parts[0].mediaType, mime).toBe(mime);
      }
    }
    expect(IMAGE_MEDIA_TYPES).toHaveLength(4);
  });
});

describe('normalizeImageParts: 拒绝向量（每种 reason 至少一条）', () => {
  const rejects = (
    content: unknown,
    reason: string,
    limits?: Partial<NormalizeImageLimits>,
  ) => {
    const result = normalizeImageParts(content, limits ?? LIMITS);
    expect(result.ok, reason).toBe(false);
    if (!result.ok) expect(result.reason, reason).toBe(reason);
    return result;
  };

  it('not_image_part：未知 part 类型与非字符串 text', () => {
    rejects([{ type: 'audio', data: 'x' }], 'not_image_part');
    rejects([{ type: 'text', text: 42 }], 'not_image_part');
    rejects(42, 'not_image_part');
  });

  it('missing_url：无 url 字段', () => {
    rejects([{ type: 'image_url' }], 'missing_url');
    rejects([{ type: 'image_url', image_url: '' }], 'missing_url');
  });

  it('invalid_url：非 http(s) 协议（allowlist 模式下）', () => {
    rejects(
      [{ type: 'image_url', image_url: 'file:///etc/passwd' }],
      'invalid_url',
      { ...LIMITS, remoteUrlMode: 'allowlist-proxy', remoteAllowedHosts: ['.example.com'] },
    );
    rejects(
      [{ type: 'image_url', image_url: 'gs://bucket/obj' }],
      'invalid_url',
      { ...LIMITS, remoteUrlMode: 'allowlist-proxy', remoteAllowedHosts: ['.example.com'] },
    );
  });

  it('unsupported_mime：白名单外 data URI', () => {
    rejects([{ type: 'image_url', image_url: 'data:image/bmp;base64,QkE=' }], 'unsupported_mime');
    rejects(
      [{ type: 'image_url', image_url: 'data:text/plain;base64,SGVsbG8=' }],
      'unsupported_mime',
    );
  });

  it('malformed_data_uri：缺 base64 段与解码为空', () => {
    rejects([{ type: 'image_url', image_url: 'data:image/png;base64,' }], 'malformed_data_uri');
    rejects([{ type: 'image_url', image_url: 'data:image/png;base64,****' }], 'malformed_data_uri');
    rejects([{ type: 'image_url', image_url: 'data:image/png,' }], 'malformed_data_uri');
  });

  it('mime_magic_mismatch：声明 MIME 与魔数不符', () => {
    // PNG 头声明为 JPEG。
    rejects(
      [{ type: 'image_url', image_url: `data:image/jpeg;base64,${PNG_1PX_BASE64}` }],
      'mime_magic_mismatch',
    );
    // 纯文本字节声明为 PNG。
    rejects(
      [{ type: 'image_url', image_url: `data:image/png;base64,${Buffer.from('not an image').toString('base64')}` }],
      'mime_magic_mismatch',
    );
  });

  it('too_many_images：超 maxImages', () => {
    const five = [1, 2, 3, 4, 5].map(() => ({ type: 'image_url', image_url: PNG_DATA_URI }));
    rejects(five, 'too_many_images', { ...LIMITS, maxImages: 4 });
  });

  it('image_too_large：单图解码超限；detail 只含数字', () => {
    const big = Buffer.alloc(5 * 1024 * 1024 + 8, 0);
    // 写合法 PNG 魔数再填零，确保魔数校验先过、大小校验命中。
    big[0] = 0x89; big[1] = 0x50; big[2] = 0x4e; big[3] = 0x47;
    const result = rejects(
      [{ type: 'image_url', image_url: `data:image/png;base64,${big.toString('base64')}` }],
      'image_too_large',
      { ...LIMITS, maxImageBytes: 4 * 1024 * 1024 },
    );
    if (!result.ok && result.detail) {
      expect(result.detail.byteLength).toBeGreaterThan(4 * 1024 * 1024);
      expect(JSON.stringify(result.detail)).not.toContain('base64');
    }
  });

  it('total_images_too_large：编码总量超限', () => {
    const four = [1, 2, 3, 4].map(() => ({ type: 'image_url', image_url: PNG_DATA_URI }));
    rejects(four, 'total_images_too_large', {
      ...LIMITS,
      maxTotalEncodedBytes: PNG_1PX_BASE64.length * 3,
    });
  });

  it('remote_url_disabled：缺省 deny 下远程 URL 一律拒绝', () => {
    rejects([{ type: 'image_url', image_url: 'https://example.com/a.png' }], 'remote_url_disabled');
    rejects([{ type: 'image_url', image_url: 'http://example.com/a.png' }], 'remote_url_disabled');
  });

  it('remote_host_not_allowed：allowlist 模式下主机不在白名单', () => {
    rejects(
      [{ type: 'image_url', image_url: 'https://evil.com/a.png' }],
      'remote_host_not_allowed',
      { ...LIMITS, remoteUrlMode: 'allowlist-proxy', remoteAllowedHosts: ['cdn.example.com'] },
    );
    // 后缀命中放行（不拒绝）。
    const result = normalizeImageParts(
      [{ type: 'image_url', image_url: 'https://img.example.com/a.png' }],
      { ...LIMITS, remoteUrlMode: 'allowlist-proxy', remoteAllowedHosts: ['.example.com'] },
    );
    expect(result.ok).toBe(true);
    if (result.ok && result.parts[0].kind === 'image') {
      expect(result.parts[0].source).toBe('remote');
    }
  });
});

describe('normalizeImageParts: 隐私红线', () => {
  it('拒绝 detail 结构上不含 data URI 原文、URL 或 base64 片段', () => {
    const secretFragment = PNG_1PX_BASE64.slice(0, 24);
    const cases: Array<[unknown, string]> = [
      [{ type: 'image_url', image_url: 'data:image/jpeg;base64,****' }, 'malformed_data_uri'],
      [{ type: 'image_url', image_url: 'data:image/bmp;base64,QkE=' }, 'unsupported_mime'],
      [{ type: 'image_url', image_url: 'https://secret-host.example/path?token=abc' }, 'remote_url_disabled'],
    ];
    for (const [content, reason] of cases) {
      const result = normalizeImageParts(content, LIMITS);
      expect(result.ok, reason).toBe(false);
      if (!result.ok) {
        const serialized = JSON.stringify(result.detail ?? {});
        expect(serialized, reason).not.toContain('data:');
        expect(serialized, reason).not.toContain('http');
        expect(serialized, reason).not.toContain(secretFragment);
        expect(IMAGE_REJECT_REASONS).toContain(result.reason);
      }
    }
  });
});

describe('normalizeRequestContent: 消息边界与聚合', () => {
  it('跨消息不合并，保留 role 与顺序；imageCount/Bytes 跨消息累加', () => {
    const result = normalizeRequestContent(
      [
        { role: 'user', content: 'first' },
        { role: 'user', content: [{ type: 'text', text: 'see' }, { type: 'image_url', image_url: PNG_DATA_URI }] },
        { role: 'assistant', content: 'ok' },
        { role: 'user', content: [{ type: 'image_url', image_url: PNG_DATA_URI }] },
      ],
      LIMITS,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.request.messages).toHaveLength(4);
    expect(result.request.messages[0].parts).toEqual([{ kind: 'text', text: 'first' }]);
    expect(result.request.messages[1].parts).toHaveLength(2);
    expect(result.request.messages[2].parts).toEqual([{ kind: 'text', text: 'ok' }]);
    expect(result.request.imageCount).toBe(2);
    expect(result.request.imageEncodedBytes).toBe(PNG_1PX_BASE64.length * 2);
  });

  it('任一消息拒绝即整体拒绝且 reason 透传', () => {
    const result = normalizeRequestContent(
      [
        { role: 'user', content: 'fine' },
        { role: 'user', content: [{ type: 'image_url', image_url: 'data:image/bmp;base64,QkE=' }] },
      ],
      LIMITS,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('unsupported_mime');
  });
});

describe('modality_counts 构造', () => {
  it('按格式桶与大小桶聚合并可过 strict schema', () => {
    const result = normalizeImageParts(
      [
        { type: 'image_url', image_url: PNG_DATA_URI },
        { type: 'image_url', image_url: PNG_DATA_URI },
      ],
      LIMITS,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const counts = buildModalityCounts(result.parts);
    expect(counts.images).toBe(2);
    expect(counts.image_format_buckets).toEqual({ png: 2 });
    expect(counts.image_size_buckets).toEqual({ lt_100k: 2 });
  });
});
