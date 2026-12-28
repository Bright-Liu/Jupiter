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

// —— 2.5 门控与 /v1/models modalities（服务级，沿用 image-input.test.ts 临时端口模式）——
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll } from 'vitest';
import { loadShellConfig } from '../../src/shell-config.ts';
import { startShellServer } from '../../src/server.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(HERE, '..', '..', 'fixtures', 'fake-agy.mjs');
const CATALOG = [{ modelId: 'gemini-4-carbon-medium', name: 'Gemini 4 Carbon (Medium)' }];

const envBackup: Record<string, string | undefined> = {};
const tmpDirs: string[] = [];

afterAll(() => {
  for (const [key, value] of Object.entries(envBackup)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

async function startVisionServer(visionModels: string) {
  for (const key of ['AGY_BIN', 'AGY_STATE_DIR', 'AGY_SHELL_IDENTITY_ID', 'AGY_SHELL_IDENTITY_ROOT', 'AGY_SHELL_PORT', 'AGY_SHELL_VISION_MODELS']) {
    envBackup[key] ??= process.env[key];
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-vision-'));
  tmpDirs.push(dir);
  fs.writeFileSync(path.join(dir, 'catalog.json'), JSON.stringify(CATALOG));
  process.env.AGY_BIN = FIXTURE;
  process.env.AGY_STATE_DIR = path.join(dir, 'state');
  fs.mkdirSync(process.env.AGY_STATE_DIR, { recursive: true });
  process.env.AGY_SHELL_IDENTITY_ID = 'it-vision';
  process.env.AGY_SHELL_IDENTITY_ROOT = dir;
  process.env.AGY_SHELL_PORT = '0';
  process.env.AGY_SHELL_VISION_MODELS = visionModels;
  const cfg = loadShellConfig();
  cfg.agy.workingDirectory = dir;
  return startShellServer(cfg);
}

async function chatOn(port: number, messages: unknown[]): Promise<{ status: number; json: any }> {
  const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-4-carbon-medium', messages }),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* 非 JSON */ }
  return { status: res.status, json };
}

test('2.5：白名单外模型收图 → 400 model_vision_unsupported，白名单内放行', async () => {
  const server = await startVisionServer('some-other-model');
  try {
    const denied = await chatOn(server.port, [
      { role: 'user', content: [{ type: 'text', text: 'see' }, pngPart()] },
    ]);
    expect(denied.status).toBe(400);
    expect(denied.json?.error?.code).toBe('image_input_unsupported');
    expect(denied.json?.error?.message).toContain('model_vision_unsupported');

    const models = await fetch(`http://127.0.0.1:${server.port}/v1/models`);
    const modelsJson: any = await models.json();
    const entry = modelsJson.data?.find((m: any) => m.id === 'gemini-4-carbon-medium');
    expect(entry?.input_modalities).toEqual(['text']);
    expect(entry?.output_modalities).toEqual(['text']);
  } finally {
    await server.close();
  }
});
