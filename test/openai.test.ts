import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ServerResponse } from 'node:http';
import { HttpError, buildZensePayload, handleChatCompletions, resolveReasoningEffort, validateChatRequest } from '../src/openai.ts';
import type { ChatDeps } from '../src/openai.ts';
import { AuthError } from '../src/auth.ts';
import { ZenseApiError } from '../src/zense.ts';
import type { ConversationPayload, SseEvent, ZenseModel } from '../src/zense.ts';

const MODELS: ZenseModel[] = [
  { key: 'zack', displayName: 'Zen-se', modelName: 'openrouter/auto', credit: 5 },
  {
    key: 'claudeOpus55',
    displayName: 'Claude Opus 5.5',
    modelName: 'anthropic/claude-opus-5.5',
    credit: 28,
    reasoningEfforts: ['max', 'high', 'medium', 'low'],
  },
];

class FakeRes {
  statusCode = 200;
  headers: Record<string, unknown> = {};
  chunks: string[] = [];
  writableEnded = false;
  destroyed = false;
  setHeader(k: string, v: unknown) {
    this.headers[k.toLowerCase()] = v;
  }
  getHeader(k: string) {
    return this.headers[k.toLowerCase()];
  }
  writeHead(status: number, headers?: Record<string, unknown>) {
    this.statusCode = status;
    if (headers) for (const [k, v] of Object.entries(headers)) this.headers[k.toLowerCase()] = v;
    return this;
  }
  write(chunk: unknown) {
    this.chunks.push(String(chunk));
    return true;
  }
  end(chunk?: unknown) {
    if (chunk !== undefined) this.chunks.push(String(chunk));
    this.writableEnded = true;
    return this;
  }
  get body() {
    return this.chunks.join('');
  }
  asRes(): ServerResponse {
    return this as unknown as ServerResponse;
  }
}

function parseSse(text: string): Array<Record<string, any> | string> {
  return text
    .split('\n\n')
    .map((b) => b.trim())
    .filter((b) => b.startsWith('data: '))
    .map((b) => {
      const payload = b.slice(6);
      return payload === '[DONE]' ? '[DONE]' : JSON.parse(payload);
    });
}

async function* gen(events: SseEvent[]) {
  for (const ev of events) yield ev;
}

function makeDeps(events: SseEvent[] | (() => AsyncGenerator<SseEvent>), overrides: Partial<ChatDeps['zense']> = {}) {
  const calls = { create: [] as ConversationPayload[], stream: [] as { id: string; payload: ConversationPayload; signal?: AbortSignal }[] };
  const zense: ChatDeps['zense'] = {
    async listModels() {
      return MODELS;
    },
    resolveModel(models, name) {
      const q = name.trim().toLowerCase();
      return models.find((m) => m.key.toLowerCase() === q || m.modelName.toLowerCase() === q || m.displayName.toLowerCase() === q) ?? null;
    },
    async createConversation(payload, signal) {
      void signal;
      calls.create.push(payload);
      return { id: 'conv-abc' };
    },
    streamMessage(id, payload, signal) {
      calls.stream.push({ id, payload, signal });
      return typeof events === 'function' ? events() : gen(events);
    },
    ...overrides,
  };
  const deps: ChatDeps = { zense };
  return { deps, calls };
}

const okEvents: SseEvent[] = [
  { code: 1, data: {} },
  { code: 11, data: { message_id: 'm1' } },
  { code: 2, data: { value: 'think' } },
  { code: 2, data: { duration_ms: 5 } },
  { code: 3, data: { value: 'Hel' } },
  { code: 3, data: { value: 'lo' } },
  { code: 4, data: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12, reasoning_tokens: 1 } },
  { code: 0, data: {} },
];

test('validateChatRequest and reasoning effort rules', () => {
  const req = validateChatRequest({ model: 'zack', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(req.model, 'zack');
  assert.equal(req.stream, false);
  assert.throws(() => validateChatRequest(null), HttpError);
  assert.throws(() => validateChatRequest({ messages: [] }), HttpError);
  assert.throws(() => validateChatRequest({ model: 'zack', messages: [], stream: 'yes' }), HttpError);
  assert.equal(resolveReasoningEffort(MODELS[0]!, 'high'), undefined);
  assert.equal(resolveReasoningEffort(MODELS[1]!, 'HIGH'), 'high');
  assert.equal(resolveReasoningEffort(MODELS[1]!, undefined), undefined);
  assert.throws(
    () => resolveReasoningEffort(MODELS[1]!, 'extreme'),
    (e: unknown) => e instanceof HttpError && e.status === 400 && e.param === 'reasoning_effort',
  );
  const payload = buildZensePayload(MODELS[1]!, 'hi', 'low');
  assert.deepEqual(payload, {
    type: 'DIRECT',
    prompt: { text: 'hi', files: [] },
    locale: 'en',
    modelKey: 'claudeOpus55',
    reasoningEffort: 'low',
  });
});

test('non-stream returns chat.completion with content, reasoning and usage', async () => {
  const { deps, calls } = makeDeps(okEvents);
  const res = new FakeRes();
  await handleChatCompletions(
    { model: 'claudeOpus55', messages: [{ role: 'user', content: 'hi' }], stream: false, reasoning_effort: 'high' },
    deps,
    res.asRes(),
    new AbortController().signal,
  );
  assert.equal(res.statusCode, 200);
  assert.match(String(res.headers['content-type']), /application\/json/);
  const body = JSON.parse(res.body);
  assert.equal(body.id, 'chatcmpl-conv-abc');
  assert.equal(body.object, 'chat.completion');
  assert.equal(body.model, 'claudeOpus55');
  assert.equal(body.choices[0].message.role, 'assistant');
  assert.equal(body.choices[0].message.content, 'Hello');
  assert.equal(body.choices[0].message.reasoning_content, 'think');
  assert.equal(body.choices[0].finish_reason, 'stop');
  assert.deepEqual(body.usage, {
    prompt_tokens: 10,
    completion_tokens: 2,
    total_tokens: 12,
    completion_tokens_details: { reasoning_tokens: 1 },
  });
  assert.equal(calls.create[0]!.reasoningEffort, 'high');
  assert.equal(calls.stream[0]!.id, 'conv-abc');
});

test('stream emits OpenAI chunks, usage chunk and [DONE]', async () => {
  const { deps } = makeDeps(okEvents);
  const res = new FakeRes();
  await handleChatCompletions(
    {
      model: 'zack',
      messages: [{ role: 'user', content: 'hi' }],
      stream: true,
      stream_options: { include_usage: true },
    },
    deps,
    res.asRes(),
    new AbortController().signal,
  );
  assert.equal(res.statusCode, 200);
  assert.match(String(res.headers['content-type']), /text\/event-stream/);
  const items = parseSse(res.body);
  assert.equal(items[items.length - 1], '[DONE]');
  const chunks = items.slice(0, -1) as Array<Record<string, any>>;
  for (const c of chunks) {
    assert.equal(c.object, 'chat.completion.chunk');
    assert.equal(c.id, 'chatcmpl-conv-abc');
    assert.equal(c.model, 'zack');
    assert.equal(typeof c.created, 'number');
  }
  assert.equal(chunks[0]!.choices[0].delta.role, 'assistant');
  const deltas = chunks.map((c) => c.choices?.[0]?.delta ?? {});
  assert.equal(deltas.filter((d) => d.reasoning_content).map((d) => d.reasoning_content).join(''), 'think');
  assert.equal(deltas.filter((d) => d.content).map((d) => d.content).join(''), 'Hello');
  const finish = chunks.find((c) => c.choices?.[0]?.finish_reason === 'stop');
  assert.ok(finish, 'expected a finish chunk');
  const usageChunk = chunks.find((c) => Array.isArray(c.choices) && c.choices.length === 0);
  assert.ok(usageChunk, 'expected usage chunk');
  assert.equal(usageChunk!.usage.total_tokens, 12);
});

test('stream without include_usage omits usage chunk', async () => {
  const { deps } = makeDeps(okEvents);
  const res = new FakeRes();
  await handleChatCompletions(
    { model: 'zack', messages: [{ role: 'user', content: 'hi' }], stream: true },
    deps,
    res.asRes(),
    new AbortController().signal,
  );
  const items = parseSse(res.body);
  assert.equal(items[items.length - 1], '[DONE]');
  const chunks = items.slice(0, -1) as Array<Record<string, any>>;
  assert.equal(chunks.some((c) => Array.isArray(c.choices) && c.choices.length === 0), false);
});

test('unknown model -> 400 model_not_found; bad messages -> 400', async () => {
  const { deps } = makeDeps([]);
  await assert.rejects(
    () => handleChatCompletions({ model: 'nope', messages: [{ role: 'user', content: 'x' }] }, deps, new FakeRes().asRes(), new AbortController().signal),
    (e: unknown) => e instanceof HttpError && e.status === 400 && e.code === 'model_not_found' && e.param === 'model',
  );
  await assert.rejects(
    () => handleChatCompletions({ model: 'zack', messages: [{ role: 'user', content: [{ type: 'image_url' }] }] }, deps, new FakeRes().asRes(), new AbortController().signal),
    (e: unknown) => e instanceof HttpError && e.status === 400 && e.param === 'messages',
  );
});

test('code 98 maps to 402 pre-stream and SSE error event mid-stream', async () => {
  const ev98: SseEvent[] = [{ code: 98, data: { error: 'InsufficientCredit', request_id: 'r1' } }];
  {
    const { deps } = makeDeps(ev98);
    await assert.rejects(
      () => handleChatCompletions({ model: 'zack', messages: [{ role: 'user', content: 'x' }] }, deps, new FakeRes().asRes(), new AbortController().signal),
      (e: unknown) => e instanceof HttpError && e.status === 402 && /credit/i.test(e.message),
    );
  }
  {
    // streaming request whose first meaningful event is 98 (after code 1 echo) must still get HTTP 402
    const { deps } = makeDeps([{ code: 1, data: {} }, ...ev98]);
    const res = new FakeRes();
    await assert.rejects(
      () => handleChatCompletions(
        { model: 'zack', messages: [{ role: 'user', content: 'x' }], stream: true },
        deps,
        res.asRes(),
        new AbortController().signal,
      ),
      (e: unknown) => e instanceof HttpError && e.status === 402 && e.type === 'insufficient_quota',
    );
    assert.equal(res.headers['content-type'], undefined, 'must not start streaming before rejecting');
    assert.equal(res.writableEnded, false);
  }
  {
    // 98 after content has already streamed -> SSE error event
    const { deps } = makeDeps([
      { code: 1, data: {} },
      { code: 3, data: { value: 'partial' } },
      { code: 98, data: { error: 'InsufficientCredit', request_id: 'r1' } },
    ]);
    const res = new FakeRes();
    await handleChatCompletions(
      { model: 'zack', messages: [{ role: 'user', content: 'x' }], stream: true },
      deps,
      res.asRes(),
      new AbortController().signal,
    );
    const items = parseSse(res.body) as Array<Record<string, any>>;
    const err = items.find((i) => i.error);
    assert.ok(err, 'expected SSE error object');
    assert.match(err!.error.message, /InsufficientCredit/);
    assert.equal(err!.error.type, 'insufficient_quota');
    assert.equal(items.some((i) => (i as unknown) === '[DONE]'), false);
  }
});

test('code 99 maps to 502 pre-stream and SSE upstream_error mid-stream', async () => {
  const ev99: SseEvent[] = [{ code: 99, data: { error: 'Boom' } }];
  {
    const { deps } = makeDeps(ev99);
    await assert.rejects(
      () => handleChatCompletions({ model: 'zack', messages: [{ role: 'user', content: 'x' }] }, deps, new FakeRes().asRes(), new AbortController().signal),
      (e: unknown) => e instanceof HttpError && e.status === 502,
    );
    const res = new FakeRes();
    await assert.rejects(
      () => handleChatCompletions(
        { model: 'zack', messages: [{ role: 'user', content: 'x' }], stream: true },
        deps,
        res.asRes(),
        new AbortController().signal,
      ),
      (e: unknown) => e instanceof HttpError && e.status === 502 && e.type === 'upstream_error',
    );
    assert.equal(res.headers['content-type'], undefined);
  }
  {
    const { deps } = makeDeps([
      { code: 1, data: {} },
      { code: 3, data: { value: 'partial' } },
      { code: 99, data: { error: 'Boom' } },
    ]);
    const res = new FakeRes();
    await handleChatCompletions(
      { model: 'zack', messages: [{ role: 'user', content: 'x' }], stream: true },
      deps,
      res.asRes(),
      new AbortController().signal,
    );
    const items = parseSse(res.body) as Array<Record<string, any>>;
    assert.equal(items.find((i) => i.error)?.error.type, 'upstream_error');
  }
});

test('upstream stream ending without code 0 is treated as an error', async () => {
  const truncated: SseEvent[] = [
    { code: 1, data: {} },
    { code: 3, data: { value: 'partial' } },
  ];
  {
    const { deps } = makeDeps(truncated);
    await assert.rejects(
      () => handleChatCompletions({ model: 'zack', messages: [{ role: 'user', content: 'x' }] }, deps, new FakeRes().asRes(), new AbortController().signal),
      (e: unknown) => e instanceof HttpError && e.status === 502 && e.type === 'upstream_error',
    );
  }
  {
    const { deps } = makeDeps(truncated);
    const res = new FakeRes();
    await handleChatCompletions(
      { model: 'zack', messages: [{ role: 'user', content: 'x' }], stream: true },
      deps,
      res.asRes(),
      new AbortController().signal,
    );
    const items = parseSse(res.body) as Array<Record<string, any>>;
    const err = items.find((i) => i.error);
    assert.ok(err, 'expected SSE error object for incomplete stream');
    assert.equal(err!.error.type, 'upstream_error');
    assert.equal(items.some((i) => (i as unknown) === '[DONE]'), false);
    assert.equal(items.some((i) => i.choices?.[0]?.finish_reason === 'stop'), false);
  }
});

test('upstream errors map to HttpError before headers are sent', async () => {
  {
    const { deps } = makeDeps([], {
      async createConversation() {
        throw new ZenseApiError('upstream down', 503);
      },
    });
    await assert.rejects(
      () => handleChatCompletions({ model: 'zack', messages: [{ role: 'user', content: 'x' }] }, deps, new FakeRes().asRes(), new AbortController().signal),
      (e: unknown) => e instanceof HttpError && e.status === 502,
    );
  }
  {
    const { deps } = makeDeps([], {
      async createConversation() {
        throw new ZenseApiError('bad', 400);
      },
    });
    await assert.rejects(
      () => handleChatCompletions({ model: 'zack', messages: [{ role: 'user', content: 'x' }] }, deps, new FakeRes().asRes(), new AbortController().signal),
      (e: unknown) => e instanceof HttpError && e.status === 400,
    );
  }
  {
    const { deps } = makeDeps([], {
      async createConversation() {
        throw new AuthError('no token');
      },
    });
    await assert.rejects(
      () => handleChatCompletions({ model: 'zack', messages: [{ role: 'user', content: 'x' }] }, deps, new FakeRes().asRes(), new AbortController().signal),
      (e: unknown) => e instanceof HttpError && e.status === 502,
    );
  }
  {
    const { deps } = makeDeps(async function* () {
      throw new ZenseApiError('rate limited', 429);
      yield { code: 0 };
    });
    await assert.rejects(
      () => handleChatCompletions({ model: 'zack', messages: [{ role: 'user', content: 'x' }], stream: true }, deps, new FakeRes().asRes(), new AbortController().signal),
      (e: unknown) => e instanceof HttpError && e.status === 429,
    );
  }
});

test('abort signal is propagated to upstream calls', async () => {
  const { deps, calls } = makeDeps(okEvents);
  const ac = new AbortController();
  await handleChatCompletions(
    { model: 'zack', messages: [{ role: 'user', content: 'hi' }] },
    deps,
    new FakeRes().asRes(),
    ac.signal,
  );
  assert.equal(calls.stream[0]!.signal, ac.signal);
});
