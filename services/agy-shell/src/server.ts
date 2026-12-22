/**
 * HTTP server exposing the vendored ACP pool as an OpenAI-compatible service.
 * Routes: GET /healthz, GET /v1/models, POST /v1/chat/completions.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { AgyModelCatalog } from './vendor/catalog.js';
import { LoopbackMcpBridge } from './vendor/mcp-bridge.js';
import { AgyWorkerPool } from './vendor/worker-pool.js';
import { ChannelBreaker, BreakerError, classifyUpstreamRejection } from './breaker.js';
import type { ShellConfig } from './shell-config.js';
import {
  buildGenerateOptions,
  collectTurn,
  deriveSessionKey,
  streamTurnAsSse,
  buildAssistantMessage,
  type ChatCompletionRequest,
  type SessionStore,
  type TurnResult,
} from './openai-translate.js';

const MAX_BODY_BYTES = 8 * 1024 * 1024;

export interface ShellServer {
  port: number;
  close(): Promise<void>;
  breaker: ChannelBreaker;
  usageLedger: Array<{ at: number; sessionKey: string; usage: Record<string, number> | undefined }>;
}

export async function startShellServer(cfg: ShellConfig): Promise<ShellServer> {
  const catalog = new AgyModelCatalog({
    cacheDir: undefined,
    getMaxContextWindow: () => cfg.agy.maxContextWindow,
  });
  const mcpBridge = new LoopbackMcpBridge();
  const pool = new AgyWorkerPool({
    getConfig: () => cfg.agy,
    mcpBridge,
    catalog,
  });
  const breaker = new ChannelBreaker(cfg.breaker);
  const sessions: SessionStore = new Map();
  const usageLedger: ShellServer['usageLedger'] = [];

  const openAiError = (res: http.ServerResponse, status: number, code: string, message: string): void => {
    const body = JSON.stringify({ error: { message, type: status < 500 ? 'invalid_request_error' : 'service_error', code } });
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(body);
  };

  const handleChat = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of req) {
      size += (c as Buffer).byteLength;
      if (size > MAX_BODY_BYTES) {
        openAiError(res, 413, 'request_too_large', `request body exceeds ${MAX_BODY_BYTES} bytes`);
        return;
      }
      chunks.push(c as Buffer);
    }
    let parsed: ChatCompletionRequest;
    try {
      parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as ChatCompletionRequest;
    } catch {
      openAiError(res, 400, 'invalid_json', 'request body is not valid JSON');
      return;
    }
    if (!parsed || typeof parsed.model !== 'string' || !Array.isArray(parsed.messages)) {
      openAiError(res, 400, 'invalid_request', 'model and messages are required');
      return;
    }

    try {
      breaker.check();
    } catch (err) {
      const be = err as BreakerError;
      openAiError(res, 503, be.kind, be.message);
      return;
    }

    const sessionKey = deriveSessionKey(parsed, req.headers['x-agy-session'] as string | undefined);
    const abort = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) abort.abort(new Error('client disconnected'));
    });
    const options = buildGenerateOptions(parsed, sessionKey, sessions, abort.signal);
    const result: TurnResult = { assistantBlocks: [] };

    try {
      if (parsed.stream === true) {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        });
        for await (const sse of streamTurnAsSse(pool, options, parsed, result)) {
          res.write(sse);
        }
        res.end();
      } else {
        await collectTurn(pool, options, result);
        if (result.errorCode !== undefined) {
          breaker.recordRejection(`${result.errorCode}: ${result.errorMessage ?? ''}`);
          openAiError(res, 502, result.errorCode, result.errorMessage ?? 'upstream turn failed');
          return;
        }
        const completion = {
          id: `chatcmpl-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: parsed.model,
          choices: [
            {
              index: 0,
              message: buildAssistantMessage(result.assistantBlocks),
              finish_reason: result.finishKind ?? 'stop',
            },
          ],
          ...(result.usage ? { usage: result.usage } : {}),
        };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(completion));
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (result.finishKind === undefined && result.errorCode === undefined) {
        breaker.recordRejection(message);
      }
      openAiError(res, 502, 'upstream_error', message);
      return;
    }

    // Bookkeeping after a settled turn (success path only).
    if (result.replayState !== undefined) {
      const entry = sessions.get(sessionKey) ?? {};
      entry.replayState = result.replayState;
      sessions.set(sessionKey, entry);
    }
    usageLedger.push({ at: Date.now(), sessionKey, usage: result.usage as Record<string, number> | undefined });
  };

  const server = http.createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (url.pathname === '/healthz') {
        const body = JSON.stringify({ ok: true, breaker: breaker.snapshot(), turns: usageLedger.length });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(body);
        return;
      }
      if (cfg.authToken !== undefined) {
        const auth = req.headers.authorization ?? '';
        if (auth !== `Bearer ${cfg.authToken}`) {
          openAiError(res, 401, 'invalid_token', 'missing or invalid Authorization bearer token');
          return;
        }
      }
      if (url.pathname === '/v1/models' && req.method === 'GET') {
        try {
          await pool.ensureCatalogLoaded();
        } catch (err) {
          openAiError(res, 502, 'catalog_unavailable', err instanceof Error ? err.message : String(err));
          return;
        }
        const snapshot = catalog.snapshot;
        const models = (snapshot?.entries ?? []).map((e) => ({
          object: 'model',
          id: e.id,
          name: e.name,
          context_window: e.contextWindow,
        }));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: models }));
        return;
      }
      if (url.pathname === '/v1/chat/completions' && req.method === 'POST') {
        await handleChat(req, res);
        return;
      }
      openAiError(res, 404, 'not_found', `no route for ${req.method} ${url.pathname}`);
    })().catch((err) => {
      if (!res.headersSent) {
        openAiError(res, 500, 'internal_error', err instanceof Error ? err.message : String(err));
      } else {
        res.end();
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(cfg.port, '127.0.0.1', () => resolve());
  });

  return {
    port: (server.address() as AddressInfo).port,
    breaker,
    usageLedger,
    close: async () => {
      server.close();
      await pool.dispose();
      await mcpBridge.close();
    },
  };
}

export { classifyUpstreamRejection };
