// add-multimodal-image-input tasks 2.2：多图翻译保序与三级限制。
// design D3「顺序保真」：text/image parts 按数组顺序映射为同一 content 块序列，
// 不再像 harden 1.4 那样把文本合并前置；限制（design D5）由 config.image 传入。
import { expect, test } from 'vitest';

import {
  buildRequestMessages,
  validateImageInputs,
  type ChatCompletionRequest,
  type ImageByteStore,
  type ImageInputLimits,
} from '../../src/openai-translate.ts';

const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const pngPart = () => ({ type: 'image_url', image_url: `data:image/png;base64,${PNG_BASE64}` });

const LIMITS: ImageInputLimits = { maxCount: 4, maxBytes: 4 * 1024 * 1024, totalMaxEncodedBytes: 6 * 1024 * 1024 };

function reqWithUserContent(content: unknown): ChatCompletionRequest {
  return { model: 'gemini-4-carbon-medium', messages: [{ role: 'user', content }] } as ChatCompletionRequest;
}

test('validateImageInputs：交错多图在限制内通过', () => {
  const req = reqWithUserContent([
    { type: 'text', text: 'a' },
    pngPart(),
    { type: 'text', text: 'b' },
    pngPart(),
  ]);
  expect(validateImageInputs(req, LIMITS)).toBeNull();
});

test('validateImageInputs：超数量拒绝（too_many_images）', () => {
  const req = reqWithUserContent([1, 2, 3, 4, 5].map(() => pngPart()));
  const err = validateImageInputs(req, LIMITS);
  expect(err?.reason).toBe('too_many_images');
  expect(err?.message).not.toContain(PNG_BASE64);
});

test('validateImageInputs：单图解码超限拒绝（image_too_large），detail 不含原图', () => {
  const big = Buffer.alloc(6 * 1024 * 1024, 0x61);
  big[0] = 0x89; big[1] = 0x50; big[2] = 0x4e; big[3] = 0x47;
  const req = reqWithUserContent([{ type: 'image_url', image_url: `data:image/png;base64,${big.toString('base64')}` }]);
  const err = validateImageInputs(req, LIMITS);
  expect(err?.reason).toBe('image_too_large');
  expect(err?.message).not.toContain('base64');
});

test('validateImageInputs：编码总量超限拒绝（total_images_too_large）', () => {
  const req = reqWithUserContent([1, 2, 3, 4].map(() => pngPart()));
  const err = validateImageInputs(req, { ...LIMITS, totalMaxEncodedBytes: PNG_BASE64.length * 2 });
  expect(err?.reason).toBe('total_images_too_large');
});

test('buildRequestMessages：text/image 交错按原始顺序映射，文本不再合并前置', () => {
  const store: ImageByteStore = new Map();
  const { messages } = buildRequestMessages(
    reqWithUserContent([
      { type: 'text', text: 'look' },
      pngPart(),
      { type: 'text', text: 'and' },
      pngPart(),
    ]),
    store,
  );
  expect(messages).toHaveLength(1);
  const blocks = messages[0]!.content as Array<{ type: string; text?: string }>;
  expect(blocks.map((b) => (b.type === 'text' ? `t:${b.text}` : 'img'))).toEqual([
    't:look',
    'img',
    't:and',
    'img',
  ]);
  expect(store.size).toBe(2);
});
