/**
 * GE streamAssist 上游客户端（assistant-adapter Task 4）。
 *
 * 来源（task-4-brief.md 与裁决）：
 * - buildUpstreamUrl/buildUpstreamHeaders 构造请求；callStreamAssist 用注入的
 *   fetchImpl 发 POST，超时用 AbortSignal.timeout 与外部 signal 合并；
 * - 非 2xx 抛 UpstreamStatusError（携带上游原始状态，detail 为响应体先脱敏
 *   再截前 200 字符的摘要）；2xx 返回 UpstreamResponse，bodyText/sseEvents 惰性消费 body 流；
 * - fetch 抛 abort 类错误时按外部 signal 是否已 aborted 区分取消与超时，
 *   归入 upstream_unavailable，不包装成 5xx；
 * - sseEvents 按行扫描 data: 前缀产出 SseEvent，非 data 行与空行跳过，
 *   [DONE] 原样产出，单事件 JSON 合法性由 Task 5 解析层校验。
 */

import type { AdapterConfig } from '../config.js';
import { AdapterError } from '../errors.js';
import { redactText } from '../redact.js';

import type { CredentialProvider } from './credentials.js';

/** 非 2xx 上游状态错误。upstreamStatus 保留原始值（含未记录进 httpStatus 的 4xx）。 */
export class UpstreamStatusError extends AdapterError {
  readonly upstreamStatus: number;

  constructor(upstreamStatus: number, detail?: string) {
    super({ kind: 'upstream_status', upstreamStatus, detail });
    this.name = 'UpstreamStatusError';
    this.upstreamStatus = upstreamStatus;
  }
}

/** 响应体异常错误。detail 为响应先脱敏后截前 200 字符的摘要。 */
export class UpstreamBodyError extends AdapterError {
  constructor(detail?: string, options?: { cause?: unknown }) {
    super({ kind: 'upstream_body', detail, cause: options?.cause });
    this.name = 'UpstreamBodyError';
  }
}

/**
 * 上游请求被取消或超时。kind=upstream_unavailable（对外 503、可重试），
 * errorClass 区分两种来源：upstream_cancelled / upstream_timeout。
 */
class UpstreamAbortError extends AdapterError {
  override readonly errorClass: string;

  constructor(errorClass: 'upstream_cancelled' | 'upstream_timeout', detail: string, cause: unknown) {
    super({ kind: 'upstream_unavailable', detail, cause });
    this.name = 'UpstreamAbortError';
    this.errorClass = errorClass;
  }
}

/** 注入的 fetch 形状；生产用全局 fetch，测试用 fake。 */
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** callStreamAssist 的依赖注入集合。 */
export interface UpstreamDeps {
  fetchImpl: FetchLike;
  provider: CredentialProvider;
  config: AdapterConfig;
}

/**
 * streamAssist 上游 URL：global 用无区域前缀 host，区域 location 用 {location}- 前缀。
 * projectId/location/appId/assistantId 四个组件已被 config 加载期的组件白名单
 * （src/config.ts checkUpstreamUrlComponents）约束为 /^[A-Za-z0-9._-]{1,64}$/，
 * 非法值在进程启动即失败；这里不做请求期复查。
 */
export function buildUpstreamUrl(config: AdapterConfig): string {
  const host = config.location === 'global'
    ? 'discoveryengine.googleapis.com'
    : `${config.location}-discoveryengine.googleapis.com`;
  return `https://${host}/v1/projects/${config.projectId}/locations/${config.location}`
    + `/collections/default_collection/engines/${config.appId}`
    + `/assistants/${config.assistantId}:streamAssist?alt=sse`;
}

/**
 * 上游请求头：Bearer 凭证 + 计费项目号 + JSON 内容类型，只有这三个键。
 * 凭证缺失时 provider.getBearerToken() 抛 credential_missing，快速失败不发请求。
 */
export async function buildUpstreamHeaders(
  provider: CredentialProvider,
  config: AdapterConfig,
): Promise<Record<string, string>> {
  const token = await provider.getBearerToken();
  return {
    Authorization: `Bearer ${token}`,
    'X-Goog-User-Project': config.projectId,
    'Content-Type': 'application/json',
  };
}

/** SSE 事件：data 行去掉前缀后的内容；[DONE] 也按原样产出，由解析层识别。 */
export interface SseEvent {
  data: string;
}

/** 2xx 响应封装。body 流只能被消费一次：bodyText 与 sseEvents 二选一调用。 */
export interface UpstreamResponse {
  status: number;
  contentType: string;
  bodyText(): Promise<string>;
  sseEvents(): AsyncGenerator<SseEvent>;
}

/** abort 类错误名清单：外部取消抛 AbortError，AbortSignal.timeout 抛 TimeoutError。 */
function isAbortLikeError(err: unknown): boolean {
  const name = (err as { name?: string } | null)?.name;
  return name === 'AbortError' || name === 'TimeoutError';
}

/** 把 abort 类错误归类：外部 signal 已 aborted 视为调用方取消，否则视为上游超时。 */
function toAbortError(err: unknown, signal: AbortSignal, timeoutMs: number): AdapterError {
  if (signal.aborted) {
    return new UpstreamAbortError('upstream_cancelled', 'upstream request cancelled by caller', err);
  }
  return new UpstreamAbortError(
    'upstream_timeout',
    `upstream request timed out after ${timeoutMs} ms`,
    err,
  );
}

/** 原始错误的可读描述，供 detail 与 cause 携带。 */
function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * 从缓冲区产出完整行的 data 事件，返回最后一段未终结行（残余缓冲）。
 * 每行先去首尾空白（同时去掉 CRLF 的 \r），再按 data: 前缀过滤。
 */
function* extractDataLines(buffer: string): Generator<SseEvent, string, void> {
  const lines = buffer.split('\n');
  const rest = lines.pop() ?? '';
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.startsWith('data:')) {
      yield { data: line.slice('data:'.length).trim() };
    }
  }
  return rest;
}

/**
 * 供错误 detail 使用的响应原文摘要：先 redact 后截断 200 字符（与 sse-parse.ts
 * 同序）。顺序不可反：先截断会把跨 200 字符边界的凭证切成残段，绕过脱敏正则
 * （Task 4 审查必修 1）；空内容回退 undefined 走缺省文案。
 */
function partialDetail(text: string): string | undefined {
  return text.length > 0 ? redactText(text).slice(0, 200) : undefined;
}

/**
 * 逐块读取 body 流还原完整文本；读流失败抛 UpstreamBodyError（带部分内容摘要），
 * abort 类失败按取消/超时归类。
 */
async function readBodyText(
  response: Response,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<string> {
  const reader = response.body?.getReader();
  if (reader === undefined) return '';
  const decoder = new TextDecoder();
  let text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return text;
  } catch (err) {
    if (isAbortLikeError(err)) throw toAbortError(err, signal, timeoutMs);
    throw new UpstreamBodyError(partialDetail(text), { cause: err });
  } finally {
    reader.releaseLock();
  }
}

/**
 * 按行扫描 body 流产出 data 事件。TextDecoder 按 stream 解码分块，
 * 跨块断裂的行由缓冲拼接；流结束后残余的未换行行也按行处理。
 */
async function* scanSseEvents(
  response: Response,
  signal: AbortSignal,
  timeoutMs: number,
): AsyncGenerator<SseEvent> {
  const reader = response.body?.getReader();
  if (reader === undefined) return;
  const decoder = new TextDecoder();
  let buffer = '';
  let head = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const decoded = decoder.decode(value, { stream: true });
      buffer += decoded;
      if (head.length < 200) head += decoded;
      buffer = yield* extractDataLines(buffer);
    }
    buffer += decoder.decode();
    // 流末尾允许最后一行不带换行符。
    const lastLine = buffer.trim();
    if (lastLine.startsWith('data:')) {
      yield { data: lastLine.slice('data:'.length).trim() };
    }
  } catch (err) {
    if (isAbortLikeError(err)) throw toAbortError(err, signal, timeoutMs);
    throw new UpstreamBodyError(partialDetail(head), { cause: err });
  } finally {
    reader.releaseLock();
  }
}

/** 2xx Response 封装为 UpstreamResponse；signal 与超时闭包进消费函数用于错误归类。 */
function createUpstreamResponse(
  response: Response,
  signal: AbortSignal,
  timeoutMs: number,
): UpstreamResponse {
  return {
    status: response.status,
    contentType: response.headers.get('Content-Type') ?? '',
    bodyText: () => readBodyText(response, signal, timeoutMs),
    sseEvents: () => scanSseEvents(response, signal, timeoutMs),
  };
}

/**
 * 调用上游 streamAssist：POST JSON payload，返回 2xx 响应封装或分类后的错误。
 * signal 与 AbortSignal.timeout(upstreamTimeoutMs) 合并；任一触发都会中断请求。
 * onDispatched：fetch 成功收到上游响应（含非 2xx）时回调一次——执行编排用它
 * 置台账 upstreamDispatched 标记。凭证缺失（fetch 前抛出）、连接被拒/超时
 * （fetch 拒绝）等未触达上游的失败不触发，这类尝试台账 query_count 记 0。
 */
export async function callStreamAssist(
  deps: UpstreamDeps,
  payload: unknown,
  signal: AbortSignal,
  onDispatched?: () => void,
): Promise<UpstreamResponse> {
  const { fetchImpl, provider, config } = deps;
  // 凭证头构造放在 try 外：credential_missing 等 AdapterError 原样上抛，不被包装。
  const headers = await buildUpstreamHeaders(provider, config);
  const mergedSignal = AbortSignal.any([signal, AbortSignal.timeout(config.upstreamTimeoutMs)]);

  let response: Response;
  try {
    response = await fetchImpl(buildUpstreamUrl(config), {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: mergedSignal,
    });
  } catch (err) {
    if (isAbortLikeError(err)) {
      throw toAbortError(err, signal, config.upstreamTimeoutMs);
    }
    if (err instanceof AdapterError) throw err;
    throw new AdapterError({
      kind: 'upstream_unavailable',
      detail: `upstream connection failed: ${errorText(err)}`,
      cause: err,
    });
  }

  // 走到这里说明上游确实收到并响应了请求（含 4xx/5xx）：才算「已发出上游请求」。
  onDispatched?.();

  if (!response.ok) {
    let detail: string | undefined;
    try {
      // 摘要取自完整错误响应体：partialDetail 内先脱敏再截 200 字符。
      detail = partialDetail(await response.text());
    } catch (err) {
      // 错误响应体读不出来也要按状态分类，不漏出原始读流异常。
      if (isAbortLikeError(err)) throw toAbortError(err, signal, config.upstreamTimeoutMs);
      if (err instanceof AdapterError) throw err;
      detail = `failed to read upstream error body: ${errorText(err)}`;
    }
    throw new UpstreamStatusError(response.status, detail);
  }

  return createUpstreamResponse(response, signal, config.upstreamTimeoutMs);
}
