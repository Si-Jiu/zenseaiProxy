import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import http from 'node:http';
import { createServer } from '../src/server.ts';
import type { Config } from '../src/config.ts';
import type { ConversationPayload, SseEvent, ZenseModel } from '../src/zense.ts';

const MODELS: ZenseModel[] = [
  { key: 'zack', displayName: 'Zen-se', modelName: 'openrouter/auto' },
  { key: 'claudeOpus55', displayName: 'Claude Opus 5.5', modelName: 'anthropic/claude-opus-5.5', provider: { key: 'claude', name: 'Anthropic' } },
];

const EVENTS: SseEvent[] = [
  { code: 1, data: {} },
  { code: 3, data: { value: 'Hel' } },
  { code: 3, data: { value: 'lo' } },
  { code: 4, data: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4, reasoning_tokens: 0 } },
  { code: 0, data: {} },
];

function baseConfig(overrides: Partial<Config> = {}): Config {
  return {
    port: 0,
    host: '127.0.0.1',
    zenseBase: 'https://z.test',
    authFile: '/tmp/does-not-matter.json',
    apiKey: null,
    modelsTtlMs: 1000,
    requestTimeoutMs: 600000,
    corsOrigins: [],
    allowedHosts: null,
    ...overrides,
  };
}

async function startServer(overrides: Partial<Config> = {}, extraDeps: { tokenCached?: () => boolean } = {}) {
  const payloads: ConversationPayload[] = [];
  const zense = {
    async listModels() {
      return MODELS;
    },
    resolveModel(models: ZenseModel[], name: string) {
      const q = name.trim().toLowerCase();
      return models.find((m) => m.key.toLowerCase() === q || m.modelName.toLowerCase() === q || m.displayName.toLowerCase() === q) ?? null;
    },
    async createConversation(payload: ConversationPayload) {
      payloads.push(payload);
      return { id: 'conv-xyz' };
    },
    async *streamMessage() {
      for (const ev of EVENTS) yield ev;
    },
  };
  const server = createServer({ config: baseConfig(overrides), zense, ...extraDeps });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;
  return {
    base,
    payloads,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test('GET /health returns ok with tokenCached without auth', async () => {
  const s = await startServer({ apiKey: 'sk-local' });
  try {
    const r = await fetch(`${s.base}/health`);
    assert.equal(r.status, 200);
    assert.deepEqual((await r.json()) as any, { status: 'ok', tokenCached: false });
  } finally {
    await s.close();
  }
  const s2 = await startServer({}, { tokenCached: () => true });
  try {
    const r = await fetch(`${s2.base}/health`);
    assert.deepEqual((await r.json()) as any, { status: 'ok', tokenCached: true });
  } finally {
    await s2.close();
  }
});

test('GET /v1/models returns OpenAI model list', async () => {
  const s = await startServer();
  try {
    const r = await fetch(`${s.base}/v1/models`);
    assert.equal(r.status, 200);
    const body = (await r.json()) as any;
    assert.equal(body.object, 'list');
    assert.equal(body.data.length, 2);
    assert.deepEqual(body.data[0], { id: 'zack', object: 'model', created: 0, owned_by: 'zenseai' });
    assert.equal(body.data[1].owned_by, 'claude');
  } finally {
    await s.close();
  }
});

test('API_KEY protects /v1 routes', async () => {
  const s = await startServer({ apiKey: 'sk-local' });
  try {
    const noAuth = await fetch(`${s.base}/v1/models`);
    assert.equal(noAuth.status, 401);
    const err = (await noAuth.json()) as any;
    assert.equal(err.error.type, 'authentication_error');
    assert.equal(err.error.code, 'invalid_api_key');

    const wrong = await fetch(`${s.base}/v1/models`, { headers: { Authorization: 'Bearer nope' } });
    assert.equal(wrong.status, 401);

    const ok = await fetch(`${s.base}/v1/models`, { headers: { Authorization: 'Bearer sk-local' } });
    assert.equal(ok.status, 200);
  } finally {
    await s.close();
  }
});

test('POST /v1/chat/completions non-stream works end-to-end', async () => {
  const s = await startServer();
  try {
    const r = await fetch(`${s.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'zack', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(r.status, 200);
    const body = (await r.json()) as any;
    assert.equal(body.choices[0].message.content, 'Hello');
    assert.deepEqual(s.payloads[0], {
      type: 'DIRECT',
      prompt: { text: 'hi', files: [] },
      locale: 'en',
      modelKey: 'zack',
    });
  } finally {
    await s.close();
  }
});

test('POST /v1/chat/completions stream works end-to-end', async () => {
  const s = await startServer();
  try {
    const r = await fetch(`${s.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'zack', messages: [{ role: 'user', content: 'hi' }], stream: true }),
    });
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type') ?? '', /text\/event-stream/);
    const text = await r.text();
    assert.match(text, /"content":"Hel"/);
    assert.match(text, /"content":"lo"/);
    assert.match(text, /data: \[DONE\]\n\n$/);
  } finally {
    await s.close();
  }
});

test('unknown model returns 400 model_not_found envelope through server', async () => {
  const s = await startServer();
  try {
    const r = await fetch(`${s.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'nope', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(r.status, 400);
    const body = (await r.json()) as any;
    assert.equal(body.error.code, 'model_not_found');
    assert.equal(body.error.param, 'model');
  } finally {
    await s.close();
  }
});

test('unknown route returns 404 envelope and malformed JSON returns 400', async () => {
  const s = await startServer();
  try {
    const r404 = await fetch(`${s.base}/nope`);
    assert.equal(r404.status, 404);
    const b404 = (await r404.json()) as any;
    assert.equal(b404.error.type, 'invalid_request_error');

    const rBad = await fetch(`${s.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{not json',
    });
    assert.equal(rBad.status, 400);
    const bBad = (await rBad.json()) as any;
    assert.match(bBad.error.message, /JSON/i);
  } finally {
    await s.close();
  }
});

test('CORS defaults to no cross-origin access; configured origins are allowed', async () => {
  {
    const s = await startServer();
    try {
      const pre = await fetch(`${s.base}/v1/chat/completions`, {
        method: 'OPTIONS',
        headers: { Origin: 'http://evil.example', 'Access-Control-Request-Method': 'POST' },
      });
      assert.equal(pre.status, 403);
      assert.equal(pre.headers.get('access-control-allow-origin'), null);
      const r = await fetch(`${s.base}/v1/models`, { headers: { Origin: 'http://evil.example' } });
      assert.equal(r.status, 403);
      assert.equal(r.headers.get('access-control-allow-origin'), null);
    } finally {
      await s.close();
    }
  }
  {
    const s = await startServer({ corsOrigins: ['http://localhost:3000'] });
    try {
      const pre = await fetch(`${s.base}/v1/chat/completions`, {
        method: 'OPTIONS',
        headers: { Origin: 'http://localhost:3000', 'Access-Control-Request-Method': 'POST' },
      });
      assert.equal(pre.status, 204);
      assert.equal(pre.headers.get('access-control-allow-origin'), 'http://localhost:3000');
      assert.match(pre.headers.get('access-control-allow-headers') ?? '', /authorization/i);
      const ok = await fetch(`${s.base}/v1/models`, { headers: { Origin: 'http://localhost:3000' } });
      assert.equal(ok.status, 200);
      assert.equal(ok.headers.get('access-control-allow-origin'), 'http://localhost:3000');
      const bad = await fetch(`${s.base}/v1/models`, { headers: { Origin: 'http://other.example' } });
      assert.equal(bad.status, 403);
    } finally {
      await s.close();
    }
  }
});

function rawGet(url: string, headers: Record<string, string>): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { headers }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: data }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('Host header validation blocks DNS rebinding on loopback bind', async () => {
  const s = await startServer();
  try {
    const evil = await rawGet(`${s.base}/v1/models`, { host: 'evil.example' });
    assert.equal(evil.status, 403);
    const local = await rawGet(`${s.base}/v1/models`, { host: new URL(s.base).host });
    assert.equal(local.status, 200);
  } finally {
    await s.close();
  }
  const s2 = await startServer({ allowedHosts: ['proxy.lan'] });
  try {
    assert.equal((await rawGet(`${s2.base}/v1/models`, { host: 'proxy.lan' })).status, 200);
    assert.equal((await rawGet(`${s2.base}/v1/models`, { host: '127.0.0.1' })).status, 403);
  } finally {
    await s2.close();
  }
});

test('POST /v1/messages non-stream and stream work end-to-end', async () => {
  const s = await startServer();
  try {
    const r = await fetch(`${s.base}/v1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'zack', max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(r.status, 200);
    const body = (await r.json()) as any;
    assert.equal(body.type, 'message');
    assert.equal(body.role, 'assistant');
    assert.equal(body.content[0].type, 'text');
    assert.equal(body.content[0].text, 'Hello');
    assert.deepEqual(body.usage, { input_tokens: 3, output_tokens: 1 });

    const rs = await fetch(`${s.base}/v1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'zack', max_tokens: 64, stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(rs.status, 200);
    assert.match(rs.headers.get('content-type') ?? '', /text\/event-stream/);
    const text = await rs.text();
    assert.match(text, /event: message_start/);
    assert.match(text, /event: content_block_delta/);
    assert.match(text, /"text_delta"/);
    assert.match(text, /event: message_stop/);
  } finally {
    await s.close();
  }
});

test('Anthropic routes accept x-api-key and return Anthropic error envelopes', async () => {
  const s = await startServer({ apiKey: 'sk-local' });
  try {
    const noAuth = await fetch(`${s.base}/v1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'zack', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(noAuth.status, 401);
    const err = (await noAuth.json()) as any;
    assert.equal(err.type, 'error');
    assert.equal(err.error.type, 'authentication_error');

    const withKey = await fetch(`${s.base}/v1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': 'sk-local' },
      body: JSON.stringify({ model: 'zack', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(withKey.status, 200);

    const withBearer = await fetch(`${s.base}/v1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer sk-local' },
      body: JSON.stringify({ model: 'zack', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(withBearer.status, 200);

    const bad = await fetch(`${s.base}/v1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': 'sk-local' },
      body: JSON.stringify({ model: 'nope', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(bad.status, 400);
    const badBody = (await bad.json()) as any;
    assert.equal(badBody.type, 'error');
    assert.equal(badBody.error.type, 'invalid_request_error');
    assert.match(badBody.error.message, /nope/);
  } finally {
    await s.close();
  }
});

test('POST /v1/messages/count_tokens returns input_tokens', async () => {
  const s = await startServer();
  try {
    const r = await fetch(`${s.base}/v1/messages/count_tokens`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'zack', messages: [{ role: 'user', content: 'hello world' }] }),
    });
    assert.equal(r.status, 200);
    const body = (await r.json()) as any;
    assert.equal(typeof body.input_tokens, 'number');
    assert.ok(body.input_tokens > 0);
  } finally {
    await s.close();
  }
});
