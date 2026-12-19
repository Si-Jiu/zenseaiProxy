import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ZenseApiError, ZenseClient } from '../src/zense.ts';
import type { ZenseModel } from '../src/zense.ts';

type Call = { url: string; init: RequestInit };

function fakeTokens(initial = 'tok-1') {
  const state = { token: initial, invalidated: [] as Array<string | undefined>, calls: 0 };
  return {
    state,
    tokens: {
      async getToken() {
        state.calls++;
        return state.token;
      },
      invalidate(t?: string) {
        state.invalidated.push(t);
      },
    },
  };
}

function client(fetchImpl: (input: string | URL | Request, init?: RequestInit) => Promise<Response>, nowMs?: () => number) {
  const { state, tokens } = fakeTokens();
  const z = new ZenseClient({
    baseUrl: 'https://z.test',
    tokens,
    fetchImpl,
    now: nowMs,
    modelsTtlMs: 1000,
  });
  return { z, state };
}

function sseResponse(chunks: Uint8Array[]): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      for (const ch of chunks) c.enqueue(ch);
      c.close();
    },
  });
  return new Response(stream, { status: 201, headers: { 'content-type': 'text/event-stream' } });
}

const enc = new TextEncoder();

test('listModels unwraps {statusCode,data} and caches until TTL expires', async () => {
  let now = 1000;
  const calls: Call[] = [];
  const models: ZenseModel[] = [{ key: 'zack', displayName: 'Zen-se', modelName: 'openrouter/auto' }];
  const { z } = client(async (url, init) => {
    calls.push({ url: String(url), init: init ?? {} });
    return new Response(JSON.stringify({ statusCode: 200, data: models }), { status: 200 });
  }, () => now);
  assert.deepEqual(await z.listModels(), models);
  assert.deepEqual(await z.listModels(), models);
  assert.equal(calls.length, 1);
  now = 2500;
  await z.listModels();
  assert.equal(calls.length, 2);
  await z.listModels(true);
  assert.equal(calls.length, 3);
  assert.equal(calls[0]!.url, 'https://z.test/api/models');
});

test('resolveModel matches key, modelName, displayName case-insensitively', () => {
  const models: ZenseModel[] = [
    { key: 'claudeOpus55', displayName: 'Claude Opus 5.5', modelName: 'anthropic/claude-opus-5.5' },
    { key: 'zack', displayName: 'Zen-se', modelName: 'openrouter/auto' },
  ];
  const { z } = client(async () => new Response('{}'));
  assert.equal(z.resolveModel(models, 'claudeOpus55')?.key, 'claudeOpus55');
  assert.equal(z.resolveModel(models, 'CLAUDEOPUS55')?.key, 'claudeOpus55');
  assert.equal(z.resolveModel(models, 'anthropic/claude-opus-5.5')?.key, 'claudeOpus55');
  assert.equal(z.resolveModel(models, 'zen-se')?.key, 'zack');
  assert.equal(z.resolveModel(models, 'nonexistent'), null);
});

test('createConversation sends Bearer JSON and unwraps data.id', async () => {
  const calls: Call[] = [];
  const { z } = client(async (url, init) => {
    calls.push({ url: String(url), init: init ?? {} });
    return new Response(JSON.stringify({ statusCode: 201, data: { id: 'conv-1' } }), { status: 201 });
  });
  const payload = { type: 'DIRECT' as const, prompt: { text: 'hi', files: [] }, locale: 'en', modelKey: 'zack' };
  const res = await z.createConversation(payload);
  assert.equal(res.id, 'conv-1');
  assert.equal(calls[0]!.url, 'https://z.test/api/conversations');
  assert.equal(calls[0]!.init.method, 'POST');
  const h = new Headers(calls[0]!.init.headers);
  assert.equal(h.get('authorization'), 'Bearer tok-1');
  assert.equal(h.get('content-type'), 'application/json');
  assert.equal(calls[0]!.init.body, JSON.stringify(payload));
});

test('401 invalidates token and retries once', async () => {
  let n = 0;
  const authHeaders: string[] = [];
  const { z, state } = client(async (_url, init) => {
    authHeaders.push(new Headers(init?.headers).get('authorization') ?? '');
    n++;
    if (n === 1) return new Response('unauthorized', { status: 401 });
    return new Response(JSON.stringify({ statusCode: 201, data: { id: 'conv-2' } }), { status: 201 });
  });
  state.token = 'tok-1';
  const { tokens } = { tokens: null };
  void tokens;
  // switch token after invalidation to simulate a refreshed token
  const origInvalidateCall = state.invalidated.length;
  const p = z.createConversation({ type: 'DIRECT', prompt: { text: 'x', files: [] }, locale: 'en', modelKey: 'zack' });
  // token stays tok-1 in this fake, so second attempt still uses tok-1; check invalidate was called
  await p;
  assert.equal(n, 2);
  assert.deepEqual(authHeaders, ['Bearer tok-1', 'Bearer tok-1']);
  assert.equal(state.invalidated.length, origInvalidateCall + 1);
  assert.equal(state.invalidated[0], 'tok-1');
});

test('two consecutive 401s throw ZenseApiError(401)', async () => {
  const { z } = client(async () => new Response('nope', { status: 401 }));
  await assert.rejects(
    () => z.createConversation({ type: 'DIRECT', prompt: { text: 'x', files: [] }, locale: 'en', modelKey: 'zack' }),
    (e: unknown) => e instanceof ZenseApiError && e.status === 401,
  );
});

test('streamMessage parses SSE split across arbitrary byte chunks including UTF-8 and trailing block', async () => {
  const raw =
    'data: {"code":1,"message":"Request","data":{}}\n\n' +
    'data: {"code":3,"message":"Text","data":{"value":"你好"}}\n\n' +
    'data: {"code":3,"message":"Text","data":{"value":"世界"}}\n\n' +
    'data: not-json\n\n' +
    'data: {"code":0,"message":"End","data":{"conversation_id":"c1"}}';
  const bytes = enc.encode(raw);
  // split every 7 bytes, including mid-multibyte sequences and mid-event
  const chunks: Uint8Array[] = [];
  for (let i = 0; i < bytes.length; i += 7) chunks.push(bytes.slice(i, i + 7));
  const calls: Call[] = [];
  const { z } = client(async (url, init) => {
    calls.push({ url: String(url), init: init ?? {} });
    return sseResponse(chunks);
  });
  const events = [];
  for await (const ev of z.streamMessage('c1', { type: 'DIRECT', prompt: { text: 'hi', files: [] }, locale: 'en', modelKey: 'zack' })) {
    events.push(ev);
  }
  assert.deepEqual(
    events.map((e) => [e.code, e.data?.value]),
    [
      [1, undefined],
      [3, '你好'],
      [3, '世界'],
      [0, undefined],
    ],
  );
  assert.equal(calls[0]!.url, 'https://z.test/api/conversations/c1');
  assert.equal(calls[0]!.init.method, 'POST');
  assert.equal(new Headers(calls[0]!.init.headers).get('authorization'), 'Bearer tok-1');
});

test('streamMessage throws ZenseApiError on non-2xx', async () => {
  const { z } = client(async () => new Response(JSON.stringify({ message: 'bad' }), { status: 400 }));
  const gen = z.streamMessage('c1', { type: 'DIRECT', prompt: { text: 'x', files: [] }, locale: 'en', modelKey: 'zack' });
  await assert.rejects(
    async () => {
      for await (const _ of gen) void _;
    },
    (e: unknown) => e instanceof ZenseApiError && e.status === 400,
  );
});

test('streamMessage rejects 200 response that is not text/event-stream', async () => {
  const { z } = client(async () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } }));
  await assert.rejects(
    async () => {
      for await (const _ of z.streamMessage('c1', { type: 'DIRECT', prompt: { text: 'x', files: [] }, locale: 'en', modelKey: 'zack' })) void _;
    },
    (e: unknown) => e instanceof ZenseApiError && e.status === 502,
  );
});

test('resolveModel normalizes Anthropic-style model ids', () => {
  const models: ZenseModel[] = [
    { key: 'claudeOpus55', displayName: 'Claude Opus 5.5', modelName: 'anthropic/claude-opus-5.5' },
    { key: 'claudeSonnet5', displayName: 'Claude Sonnet 5', modelName: 'anthropic/claude-sonnet-5' },
  ];
  const { z } = client(async () => new Response('{}'));
  assert.equal(z.resolveModel(models, 'claude-opus-5.5')?.key, 'claudeOpus55');
  assert.equal(z.resolveModel(models, 'claude-opus-5.5-20260101')?.key, 'claudeOpus55');
  assert.equal(z.resolveModel(models, 'claude-sonnet-5')?.key, 'claudeSonnet5');
  assert.equal(z.resolveModel(models, 'claude-sonnet-55'), null);
  assert.equal(z.resolveModel(models, 'claude-opus-5'), null);
});

test('resolveModel strips [1m] style context suffix', () => {
  const models: ZenseModel[] = [
    { key: 'deepseekV41Flash', displayName: 'DeepSeek V4.1 Flash', modelName: 'deepseek/deepseek-v4.1-flash' },
  ];
  const { z } = client(async () => new Response('{}'));
  assert.equal(z.resolveModel(models, 'deepseekV41Flash[1m]')?.key, 'deepseekV41Flash');
  assert.equal(z.resolveModel(models, 'deepseek-v4.1-flash[1M]')?.key, 'deepseekV41Flash');
});
