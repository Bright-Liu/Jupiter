/**
 * 脱敏端到端断言（Task 10，tasks 2.4 收口）。
 *
 * 断言口径来自 task-10-brief.md 与任务裁决，覆盖三条跨模块泄露防线：
 * - 场景一：上游 500 错误体混入 `Authorization: Bearer ya29.fake-example`
 *   与 `sk-abc123def4567890`，走完整 executeAssist（maxRetries=0 不重试），
 *   收集全部 ExecutorEvent（chunk data、error.message/detail/errorClass），
 *   拼接后断言不含两个凭据字面量；
 * - 场景二：请求 user 消息含独特标记串走成功流，收集全部 chunk data、
 *   台账事件（内存 sink + 行式日志输出）与 prom-client registry 文本，
 *   拼接后断言不含提示词正文标记；
 * - 场景三：toErrorBody(AdapterError) 序列化后不含 `Bearer`、`sk-`、
 *   `X-Goog-User-Project` 值、`identity_unavailable` 字样。
 *
 * 每个场景都带正向对照断言（确认敏感串真的进入了被测管道、输出真的产生），
 * 防止「断言恒真」的空转测试。若断言失败应修 src/ 实现而非放宽断言。
 */
import { describe, expect, it } from 'vitest';

import { Registry } from 'prom-client';

import type { AdapterConfig } from '../../src/config.js';
import { AdapterError, toErrorBody } from '../../src/errors.js';
import { parseChatRequest } from '../../src/protocol/openai-request.js';
import { executeAssist, type ExecuteDeps, type ExecutorEvent } from '../../src/executor/assist-executor.js';
import { createFakeSelector } from '../../src/identity/fake.js';
import { buildChannel1Event } from '../../src/ledger/attempt-event.js';
import { InMemoryLedgerSink, LoggingLedgerSink } from '../../src/ledger/sink.js';
import type { AttemptLedgerDraft } from '../../src/executor/assist-executor.js';
import type { FetchLike } from '../../src/upstream/client.js';
import { StaticTokenCredentialProvider } from '../../src/upstream/credentials.js';
import { createAttemptMetrics } from '../../src/server/metrics.js';

/** 场景二使用的提示词正文标记串：独特到不会出现在任何正常输出里。 */
const USER_PROMPT_MARKER = 'USER-SECRET-PROMPT-MARKER-12345';

/** 场景一/三共用的两条敏感凭据字面量（fake 值，非真实凭证）。 */
const LEAKED_GOOGLE_TOKEN = 'ya29.fake-example';
const LEAKED_API_KEY = 'sk-abc123def4567890';

/** 测试用配置：与执行编排测试同款；maxRetries 由用例覆写。 */
function testConfig(overrides?: Partial<AdapterConfig>): AdapterConfig {
  return {
    port: 0,
    projectId: 'proj-1',
    location: 'global',
    appId: 'app-1',
    assistantId: 'assist-1',
    upstreamTimeoutMs: 300000,
    maxRetries: 1,
    modelMap: { 'ge-streamassist': '' },
    bearerToken: 'fake-bearer-token',
    ...overrides,
  };
}

/** GE SSE 单事件 data 行文本（与执行编排测试夹具同款结构）。 */
function sseData(json: string): string {
  return `data: ${json}\n\n`;
}

/** 构造一条 GE text 事件的 SSE 帧。 */
function textFrame(text: string): string {
  return sseData(JSON.stringify({ answer: { replies: [{ groundedContent: { content: { text } } }] } }));
}

/** 构造一条 GE thought 事件的 SSE 帧。 */
function thoughtFrame(text: string): string {
  return sseData(
    JSON.stringify({
      answer: { replies: [{ groundedContent: { content: { thought: true, text } } }] },
    }),
  );
}

/** body 为 ReadableStream 的 fake 2xx SSE Response，chunks 逐段下发。 */
function streamResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

/** 组装 ExecuteDeps：fetchImpl/config/onLedger/metrics 可注入，selector 用 fake。 */
function makeDeps(options: {
  fetchImpl: FetchLike;
  config: AdapterConfig;
  onLedger?: (e: AttemptLedgerDraft) => void;
  metrics?: ExecuteDeps['metrics'];
}): ExecuteDeps {
  return {
    fetchImpl: options.fetchImpl,
    provider: new StaticTokenCredentialProvider('fake-bearer-token'),
    selector: createFakeSelector(),
    config: options.config,
    onLedger: options.onLedger ?? (() => {}),
    // 指标缺省走真实实现 + 独立 registry，让泄露面覆盖 Prometheus 文本输出。
    metrics: options.metrics ?? createAttemptMetrics(new Registry()),
  };
}

/** 消费执行器全部事件：拼接成单一文本供「不含敏感串」断言使用。 */
async function collectAllEventText(gen: AsyncGenerator<ExecutorEvent>): Promise<{
  text: string;
  errors: AdapterError[];
  endCount: number;
}> {
  const pieces: string[] = [];
  const errors: AdapterError[] = [];
  let endCount = 0;
  for await (const event of gen) {
    if (event.type === 'chunk') {
      pieces.push(event.data);
    } else if (event.type === 'error') {
      errors.push(event.error);
      // error.message 进对外错误体；detail/errorClass 进内部日志与台账，
      // 三处都在泄露面上，一并纳入拼接文本。
      pieces.push(event.error.message, event.error.detail ?? '', event.error.errorClass);
    } else {
      endCount += 1;
      pieces.push('end');
    }
  }
  return { text: pieces.join('\n'), errors, endCount };
}

describe('脱敏端到端断言', () => {
  it('场景一：上游 500 错误体混入凭据时，事件序列不含凭据字面量', async () => {
    // 构造 500 响应体：凭据混在错误详情里，且位于前 200 字符摘要窗口内
    //（上游客户端只取前 200 字符进 detail）。
    const leakyBody = JSON.stringify({
      error: {
        code: 500,
        message: `upstream exploded while calling with Authorization: Bearer ${LEAKED_GOOGLE_TOKEN}`
          + ` and api key ${LEAKED_API_KEY}`,
      },
    });
    const fetchImpl: FetchLike = async () =>
      new Response(leakyBody, { status: 500, headers: { 'Content-Type': 'application/json' } });

    const ledgerDrafts: AttemptLedgerDraft[] = [];
    const deps = makeDeps({
      fetchImpl,
      config: testConfig({ maxRetries: 0 }),
      onLedger: (draft) => ledgerDrafts.push(draft),
    });

    const { text, errors, endCount } = await collectAllEventText(
      executeAssist(deps, {
        callerId: 'caller-redact-1',
        model: 'ge-streamassist',
        body: {
          model: 'ge-streamassist',
          stream: true,
          messages: [{ role: 'user', content: '你好' }],
        },
        correlationId: 'corr-redact-1',
        signal: new AbortController().signal,
      }),
    );

    // 正向对照：确实走了「上游 500 → error + end」路径，且泄漏体真的被
    // 消费进了错误消息（脱敏占位符出现），只尝试一次（maxRetries=0 不重试）。
    expect(errors).toHaveLength(1);
    expect(errors[0]?.kind).toBe('upstream_status');
    expect(errors[0]?.httpStatus).toBe(500);
    expect(errors[0]?.message).toContain('[REDACTED]');
    expect(endCount).toBe(1);
    expect(ledgerDrafts).toHaveLength(1);

    // 泄露断言：全部事件文本不含两个凭据字面量。
    expect(text).not.toContain(LEAKED_GOOGLE_TOKEN);
    expect(text).not.toContain(LEAKED_API_KEY);
  });

  it('场景二：成功流的分片、台账与指标输出不含提示词正文标记', async () => {
    // fake fetch 记录收到的上游请求体（正向对照用），返回不含标记的正常回答。
    const upstreamBodies: string[] = [];
    const fetchImpl: FetchLike = async (_input, init) => {
      upstreamBodies.push(String(init?.body ?? ''));
      return streamResponse([
        textFrame('您的订单已在配送中。'),
        thoughtFrame('用户询问订单状态，需要查询物流信息。'),
      ]);
    };

    const sink = new InMemoryLedgerSink();
    const logLines: string[] = [];
    const logSink = new LoggingLedgerSink({ write: (line) => logLines.push(line) });
    const registry = new Registry();
    const metrics = createAttemptMetrics(registry);
    const receivedAt = new Date();

    const deps = makeDeps({
      fetchImpl,
      config: testConfig({ maxRetries: 0 }),
      onLedger: (draft) => {
        const event = buildChannel1Event({
          callerId: 'caller-redact-2',
          correlationId: 'corr-redact-2',
          model: 'ge-streamassist',
          draft,
          receivedAt,
          finishedAt: new Date(),
        });
        // 双 sink 落地：内存版供结构断言，日志版模拟真实行式日志输出。
        void sink.append(event);
        void logSink.append(event);
      },
      metrics,
    });

    const { text, errors } = await collectAllEventText(
      executeAssist(deps, {
        callerId: 'caller-redact-2',
        model: 'ge-streamassist',
        body: {
          model: 'ge-streamassist',
          stream: true,
          messages: [
            { role: 'system', content: '你是 Jupiter 平台的坐席助手。' },
            { role: 'user', content: `请帮我查询订单状态 ${USER_PROMPT_MARKER}，谢谢。` },
          ],
        },
        correlationId: 'corr-redact-2',
        signal: new AbortController().signal,
      }),
    );

    // 正向对照：标记串真的进了发往上游的请求体（提示词确实流经了管道）。
    expect(upstreamBodies).toHaveLength(1);
    expect(upstreamBodies[0]).toContain(USER_PROMPT_MARKER);
    // 正向对照：成功流真的产生了分片、台账与指标输出。
    expect(text).toContain('您的订单已在配送中。');
    expect(errors).toHaveLength(0);
    expect(sink.events).toHaveLength(1);
    expect(logLines).toHaveLength(1);
    const metricsText = await registry.metrics();
    expect(metricsText).toContain('jupiter_model_requests_total');

    // 泄露断言：分片 + 台账事件（内存与行式日志两路）+ 指标文本拼接后
    // 不含提示词正文标记。
    const allOutput = [text, JSON.stringify(sink.events), ...logLines, metricsText].join('\n');
    expect(allOutput).not.toContain(USER_PROMPT_MARKER);
  });

  it('场景三：toErrorBody 序列化后不含 Bearer、sk-、项目头值与内部 kind 字样', () => {
    // 模拟身份侧内部错误：detail 里混入 Bearer 令牌、API Key 与计费项目头
    //（真实场景是上游 SDK 报错回显了完整请求）。构造在 AdapterError 内部
    // 统一脱敏，对外错误体再经 toErrorBody 输出。
    const err = new AdapterError({
      kind: 'identity_unavailable',
      detail: `identity broker call failed with Authorization: Bearer ${LEAKED_GOOGLE_TOKEN}`
        + ` and api key ${LEAKED_API_KEY} for billing project X-Goog-User-Project: gcp-billing-project-42`,
      requestId: 'req-redact-3',
    });

    const body = toErrorBody(err);
    const serialized = JSON.stringify(body);

    // 正向对照：脱敏占位符在消息里，对外码固定 internal_error。
    expect(body.error.message).toContain('[REDACTED]');
    expect(body.error.type).toBe('internal_error');
    expect(body.error.code).toBe('internal_error');
    expect(body.error.request_id).toBe('req-redact-3');

    // 泄露断言：凭据字面量、Bearer 字样、项目头（名与值）与内部 kind
    // 都不出现在序列化后的对外错误体中。
    expect(serialized).not.toContain('Bearer');
    expect(serialized).not.toContain(LEAKED_GOOGLE_TOKEN);
    expect(serialized).not.toContain(LEAKED_API_KEY);
    expect(serialized).not.toContain('gcp-billing-project-42');
    expect(serialized).not.toContain('X-Goog-User-Project');
    expect(serialized).not.toContain('identity_unavailable');
  });
});

describe('图像拒绝脱敏端到端（add-multimodal-image-input tasks 3.5）', () => {
  it('image_url 分片被拒时：错误体不含 data URI 片段与 URL 原文（parse→errorBody 全链路）', async () => {
    // 伪签名 data URI（不含真实图片，注入可检索的哨兵串）与签名 URL 两种形态。
    const sentinel = 'LEAKY_IMAGE_SENTINEL_Q7f9';
    const leakyDataUri = `data:image/png;base64,${Buffer.from(sentinel.repeat(4)).toString('base64')}`;
    const leakyUrl = 'https://signed.example.com/a.png?sig=LEAKY_SIG_TOKEN';
    for (const imagePart of [
      { type: 'image_url', image_url: leakyDataUri },
      { type: 'image_url', image_url: { url: leakyUrl } },
    ]) {
      let body: unknown;
      try {
        parseChatRequest(
          {
            model: 'ge-streamassist',
            messages: [{ role: 'user', content: [{ type: 'text', text: '看图' }, imagePart] }],
          },
          testConfig({ maxRetries: 0 }),
          { callerId: 'caller-redact-image' },
        );
        expect.unreachable('image part must be rejected');
      } catch (err) {
        body = toErrorBody(err as AdapterError);
      }
      const serialized = JSON.stringify(body);
      expect(body).toMatchObject({ error: { code: 'image_input_unsupported' } });
      expect(serialized).not.toContain('data:');
      expect(serialized).not.toContain('LEAKY_IMAGE_SENTINEL');
      expect(serialized).not.toContain('LEAKY_SIG_TOKEN');
      expect(serialized).not.toContain('signed.example.com');
    }
  });
});
