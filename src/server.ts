import http from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TokenManager } from './auth.ts';
import { loadConfig } from './config.ts';
import type { Config } from './config.ts';
import { HttpError, handleChatCompletions, mapError } from './openai.ts';
import {
  countAnthropicTokens,
  handleAnthropicMessages,
  sendAnthropicError,
} from './anthropic.ts';
import { ZenseClient } from './zense.ts';
import type { ZenseClient as ZenseClientType } from './zense.ts';

const MAX_BODY_BYTES = 20 * 1024 * 1024;

export type ZenseLike = Pick<
  ZenseClientType,
  'listModels' | 'resolveModel' | 'createConversation' | 'streamMessage'
>;

export interface ServerDeps {
  config: Config;
  zense: ZenseLike;
  tokenCached?: () => boolean;
}

function defaultAllowedHosts(host: string): string[] | null {
  const h = host.toLowerCase();
  // Binding to all interfaces is an explicit opt-in to external access; rely on API_KEY there.
  if (h === '0.0.0.0' || h === '::' || h === '') return null;
  const base = ['localhost', '127.0.0.1', '[::1]'];
  if (!base.includes(h)) base.push(h);
  return base;
}

function hostnameFromHostHeader(raw: string): string {
  try {
    return new URL(`http://${raw}`).hostname.toLowerCase();
  } catch {
    return raw.toLowerCase();
  }
}

function hostAllowed(req: IncomingMessage, config: Config): boolean {
  const raw = req.headers.host;
  if (!raw) return true;
  const allowed = config.allowedHosts ?? defaultAllowedHosts(config.host);
  if (allowed === null) return true;
  return allowed.includes(hostnameFromHostHeader(raw));
}

function originAllowed(origin: string, config: Config): boolean {
  const lower = origin.toLowerCase();
  return config.corsOrigins.includes('*') || config.corsOrigins.includes(lower);
}

function applyCors(req: IncomingMessage, res: ServerResponse, config: Config): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  if (!originAllowed(origin, config)) return false;
  res.setHeader('Access-Control-Allow-Origin', config.corsOrigins.includes('*') ? '*' : origin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  res.setHeader('Access-Control-Max-Age', '86400');
  return true;
}

function sendError(
  res: ServerResponse,
  status: number,
  message: string,
  type: string,
  param: string | null = null,
  code: string | null = null,
): void {
  if (res.headersSent) {
    if (!res.writableEnded) res.end();
    return;
  }
  const body = JSON.stringify({ error: { message, type, param, code } });
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}

function sendHttpError(res: ServerResponse, err: HttpError): void {
  sendError(res, err.status, err.message, err.type, err.param, err.code);
}

function timingSafeEqualStr(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function authorized(req: IncomingMessage, apiKey: string | null): boolean {
  if (!apiKey) return true;
  const header = req.headers.authorization;
  if (typeof header === 'string' && header.startsWith('Bearer ')) {
    if (timingSafeEqualStr(header.slice('Bearer '.length).trim(), apiKey)) return true;
  }
  const xKey = req.headers['x-api-key'];
  if (typeof xKey === 'string' && timingSafeEqualStr(xKey.trim(), apiKey)) return true;
  return false;
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req as AsyncIterable<Buffer | string>) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new HttpError(413, 'Request body too large', 'invalid_request_error', { code: 'payload_too_large' });
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (text.trim() === '') {
    throw new HttpError(400, 'Request body must be valid JSON', 'invalid_request_error', { code: 'invalid_json' });
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, 'Request body must be valid JSON', 'invalid_request_error', { code: 'invalid_json' });
  }
}

export function createServer(deps: ServerDeps): Server {
  const { config, zense } = deps;

  return http.createServer(async (req, res) => {
    const method = req.method ?? 'GET';
    let pathname = '/';
    try {
      pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
    } catch {
      sendError(res, 400, 'Invalid request URL', 'invalid_request_error');
      return;
    }

    if (!hostAllowed(req, config)) {
      sendError(res, 403, 'Host not allowed', 'invalid_request_error', null, 'host_not_allowed');
      return;
    }
    if (!applyCors(req, res, config)) {
      sendError(res, 403, 'Origin not allowed', 'invalid_request_error', null, 'origin_not_allowed');
      return;
    }

    const isAnthropic = pathname === '/v1/messages' || pathname.startsWith('/v1/messages/');

    if (method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    try {
      if (pathname === '/health') {
        if (method !== 'GET') {
          sendError(res, 405, 'Method not allowed', 'invalid_request_error');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ status: 'ok', tokenCached: deps.tokenCached ? deps.tokenCached() : false }));
        return;
      }

      if (pathname === '/v1/models' || pathname === '/v1/chat/completions' || isAnthropic) {
        if (!authorized(req, config.apiKey)) {
          if (isAnthropic) {
            sendAnthropicError(res, 401, 'Incorrect API key provided');
          } else {
            sendError(
              res,
              401,
              'Incorrect API key provided',
              'authentication_error',
              null,
              'invalid_api_key',
            );
          }
          return;
        }
      }

      if (pathname === '/v1/models') {
        if (method !== 'GET') {
          sendError(res, 405, 'Method not allowed', 'invalid_request_error');
          return;
        }
        const models = await zense.listModels();
        const data = models.map((m) => ({
          id: m.key,
          object: 'model',
          created: 0,
          owned_by: typeof m.provider?.key === 'string' ? m.provider.key : 'zenseai',
        }));
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ object: 'list', data }));
        return;
      }

      if (pathname === '/v1/chat/completions') {
        if (method !== 'POST') {
          sendError(res, 405, 'Method not allowed', 'invalid_request_error');
          return;
        }
        const body = await readJsonBody(req);
        const ac = new AbortController();
        res.on('close', () => {
          if (!res.writableEnded) ac.abort();
        });
        await handleChatCompletions(body, { zense }, res, ac.signal);
        return;
      }

      if (pathname === '/v1/messages') {
        if (method !== 'POST') {
          sendAnthropicError(res, 405, 'Method not allowed');
          return;
        }
        const body = await readJsonBody(req);
        const ac = new AbortController();
        res.on('close', () => {
          if (!res.writableEnded) ac.abort();
        });
        await handleAnthropicMessages(body, { zense }, res, ac.signal);
        return;
      }

      if (pathname === '/v1/messages/count_tokens') {
        if (method !== 'POST') {
          sendAnthropicError(res, 405, 'Method not allowed');
          return;
        }
        const body = await readJsonBody(req);
        const result = countAnthropicTokens(body);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(result));
        return;
      }

      if (isAnthropic) {
        sendAnthropicError(res, 404, `Unknown route: ${method} ${pathname}`);
        return;
      }
      sendError(res, 404, `Unknown route: ${method} ${pathname}`, 'invalid_request_error', null, 'not_found');
    } catch (err) {
      const mapped = mapError(err);
      if (res.headersSent) {
        if (!res.writableEnded && !res.destroyed) res.end();
        return;
      }
      if (isAnthropic) {
        sendAnthropicError(res, mapped.status, mapped.message);
      } else {
        sendHttpError(res, mapped);
      }
    }
  });
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return path.resolve(entry) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const config = loadConfig();
  const tokens = new TokenManager({ authFile: config.authFile, baseUrl: config.zenseBase });
  const zense = new ZenseClient({
    baseUrl: config.zenseBase,
    tokens,
    modelsTtlMs: config.modelsTtlMs,
  });
  const server = createServer({ config, zense, tokenCached: () => tokens.hasCachedToken() });
  server.listen(config.port, config.host, () => {
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : config.port;
    console.log(`zenseai proxy listening on http://${config.host}:${port}`);
    console.log(`upstream: ${config.zenseBase} | auth file: ${config.authFile} | api key: ${config.apiKey ? 'enabled' : 'disabled'}`);
  });
  const shutdown = () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
