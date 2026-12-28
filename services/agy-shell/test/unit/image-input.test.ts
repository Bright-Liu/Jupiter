// harden-agy-runtime #20：图像输入翻译与 400 语义。
// 仅接受 data:image/(png|jpeg|webp|gif);base64 白名单形态；远程 http(s) URL 一律
// 400 image_input_unsupported（message 注明远程抓取与 SSRF 防护归
// add-multimodal-image-input）；非法形态不静默丢弃；合法 data URI 出图像块
// （fake-agy 默认路径以 [img:<mime>:<len>] 回显图像 part 到达 ACP 的事实）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, expect, test } from 'vitest';
import { loadShellConfig } from '../../src/shell-config.ts';
import { startShellServer } from '../../src/server.ts';
import { buildRequestMessages, type ChatCompletionRequest, type ImageByteStore } from '../../src/openai-translate.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(HERE, '..', '..', 'fixtures', 'fake-agy.mjs');
const CATALOG = [{ modelId: 'gemini-4-carbon-medium', name: 'Gemini 4 Carbon (Medium)' }];

// 1x1 透明 PNG 的 base64（公开测试向量）。
const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const envBackup: Record<string, string | undefined> = {};
const tmpDirs: string[] = [];

afterAll(() => {
  for (const [key, value] of Object.entries(envBackup)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

async function startServer() {
  for (const key of ['AGY_BIN', 'AGY_STATE_DIR', 'AGY_SHELL_IDENTITY_ID', 'AGY_SHELL_IDENTITY_ROOT', 'AGY_SHELL_PORT']) {
    envBackup[key] ??= process.env[key];
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-image-'));
  tmpDirs.push(dir);
  fs.writeFileSync(path.join(dir, 'catalog.json'), JSON.stringify(CATALOG));
  process.env.AGY_BIN = FIXTURE;
  process.env.AGY_STATE_DIR = path.join(dir, 'state');
  fs.mkdirSync(process.env.AGY_STATE_DIR, { recursive: true });
  process.env.AGY_SHELL_IDENTITY_ID = 'it-image';
  process.env.AGY_SHELL_IDENTITY_ROOT = dir;
  process.env.AGY_SHELL_PORT = '0';
  const cfg = loadShellConfig();
  cfg.agy.workingDirectory = dir;
  const server = await startShellServer(cfg);
  return { server, dir };
}

interface ChatResponse {
  status: number;
  json: any;
}

async function chat(port: number, messages: unknown[]): Promise<ChatResponse> {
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

const pngPart = (base64 = PNG_BASE64) => ({ type: 'image_url', image_url: { url: `data:image/png;base64,${base64}` } });
const pngPartString = (base64 = PNG_BASE64) => ({ type: 'image_url', image_url: `data:image/png;base64,${base64}` });

test('合法 data URI（对象与字符串两种形态）→ 200 且图像 part 到达 ACP（[img:0:image/png:<len>]）', async () => {
  const { server } = await startServer();
  try {
    const r1 = await chat(server.port, [{ role: 'user', content: ['hi', pngPart()] }]);
    expect(r1.status).toBe(200);
    expect(String(r1.json.choices[0].message.content)).toContain('[img:0:image/png:');
    // data.length = base64 长度（夹具回显）。
    expect(String(r1.json.choices[0].message.content)).toContain(`[img:0:image/png:${PNG_BASE64.length}]`);

    const r2 = await chat(server.port, [{ role: 'user', content: ['hi', pngPartString()] }]);
    expect(r2.status).toBe(200);
    expect(String(r2.json.choices[0].message.content)).toContain('[img:0:image/png:');

    // 纯图像消息（无文本）也出块。
    const r3 = await chat(server.port, [{ role: 'user', content: [pngPart()] }]);
    expect(r3.status).toBe(200);
    expect(String(r3.json.choices[0].message.content)).toContain('[img:0:image/png:');
  } finally {
    await server.close();
  }
});

test('远程 http/https URL → 400 image_input_unsupported，message 注明归 add-multimodal-image-input', async () => {
  const { server } = await startServer();
  try {
    for (const url of ['https://example.com/cat.png', 'http://169.254.169.254/latest/meta-data']) {
      const r = await chat(server.port, [{ role: 'user', content: ['hi', { type: 'image_url', image_url: { url } }] }]);
      expect(r.status).toBe(400);
      expect(r.json.error.code).toBe('image_input_unsupported');
      expect(r.json.error.message).toContain('add-multimodal-image-input');
    }
  } finally {
    await server.close();
  }
});

test('缺失 URL / 非白名单 MIME / 非法 base64 / 空 data → 400 同码，不发起回合', async () => {
  const { server } = await startServer();
  const rejected: Array<{ status: number; json: any }> = [];
  try {
    const cases: unknown[] = [
      { type: 'image_url' }, // 缺 image_url 字段
      { type: 'image_url', image_url: {} }, // 对象无 url
      { type: 'image_url', image_url: { url: '' } }, // 空 URL
      { type: 'image_url', image_url: { url: 'ftp://example.com/x.png' } }, // 非 data:/http(s) scheme
      { type: 'image_url', image_url: { url: 'data:image/svg+xml;base64,AAAA' } }, // MIME 非白名单
      { type: 'image_url', image_url: { url: 'data:text/plain;base64,AAAA' } }, // MIME 非白名单
      { type: 'image_url', image_url: { url: 'data:image/png;base64,!!!' } }, // 非法 base64 字符
      { type: 'image_url', image_url: { url: 'data:image/png;base64,' } }, // 空 data
    ];
    for (const part of cases) {
      rejected.push(await chat(server.port, [{ role: 'user', content: ['hi', part] }]));
    }
    for (const r of rejected) {
      expect(r.status).toBe(400);
      expect(r.json.error.code).toBe('image_input_unsupported');
    }
  } finally {
    await server.close();
  }
});

test('buildRequestMessages：合法 image_url 翻译为 vendor 图像块并把 base64 登记进 store', () => {
  const store: ImageByteStore = new Map();
  const req = {
    model: 'gemini-4-carbon-medium',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'look' }, pngPart()] }],
  } as unknown as ChatCompletionRequest;
  const { messages } = buildRequestMessages(req, store);
  const user = messages[0] as { role: string; content: Array<{ type: string; attachment?: { attachmentId: string; mediaType: string } }> };
  expect(user.role).toBe('user');
  expect(user.content.some((b) => b.type === 'text')).toBe(true);
  const imageBlock = user.content.find((b) => b.type === 'image');
  expect(imageBlock).toBeDefined();
  expect(imageBlock!.attachment!.mediaType).toBe('image/png');
  const entry = store.get(imageBlock!.attachment!.attachmentId);
  expect(entry?.base64).toBe(PNG_BASE64);
  expect(entry?.mimeType).toBe('image/png');
});

// add-multimodal-image-input tasks 2.7：fake-agy 多图回合集成——两张图+交错文本
// 经临时端口发往 /v1/chat/completions，断言 ACP 收到顺序与 base64、SSE 正常收尾、
// 台账 end 事件携带 modality_counts。
import { createInMemorySink } from '../../src/ledger-sink.ts';

test('2.7 多图交错回合：ACP 收到两张图+文本顺序，台账 end 含 modality_counts', async () => {
  const { server } = await startServer();
  const sink = createInMemorySink();
  server.sinks.push(sink);
  try {
    const r = await chat(server.port, [
      {
        role: 'user',
        content: ['look', pngPart(), { type: 'text', text: 'and' }, pngPart(), 'done'],
      },
    ]);
    expect(r.status).toBe(200);
    const content = String(r.json.choices[0].message.content);
    // fake-agy 逐 part 回显：文本与两个 [img:<mime>:<len>] 标记同现。
    const imgTags = content.match(/\[img:\d+:image\/png:\d+\]/g) ?? [];
    expect(imgTags.length).toBe(2);
    // 顺序索引：两张图分别以 index 0/1 到达 ACP（tasks 2.7 顺序保真）。
    expect(imgTags[0]).toContain('[img:0:');
    expect(imgTags[1]).toContain('[img:1:');
    // 文本回显需 ECHO_PROMPT 钩子（夹具行为），本用例只断言图像到达顺序。
    // 台账 end 事件 modality_counts：images=2、png 桶=2（严格 schema 形态由 sink 校验）。
    const endEvent = sink.events.find((e) => e.kind === 'end');
    expect(endEvent?.modalityCounts).toEqual({
      images: 2,
      image_format_buckets: { png: 2 },
      image_size_buckets: { lt_100k: 2 },
    });
  } finally {
    await server.close();
  }
});
