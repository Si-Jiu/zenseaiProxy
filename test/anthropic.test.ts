import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ServerResponse } from 'node:http';
import {
  HttpError,
  anthropicToPromptMessages,
  countAnthropicTokens,
  handleAnthropicMessages,
  resolveAnthropicEffort,
  validateAnthropicRequest,
} from '../src/anthropic.ts';
import type { AnthropicDeps } from '../src/anthropic.ts';
import type { SseEvent, ZenseModel } from '../src/zense.ts';

const MODELS: ZenseModel[] = [
  { key: 'zack', displayName: 'Zen-se', modelName: 'openrouter/auto' },
  {
    key: 'claudeOpus55',
    displayName: 'Claude Opus 5.5',
    modelName: 'anthropic/claude-opus-5.5',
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

function parseAnthropicSse(text: string): Array<{ event: string; data: any }> {
  return text
    .split('\n\n')
    .map((b) => b.trim())
    .filter(Boolean)
    .map((block) => {
      let event = '';
      let data = '';
      for (const line of block.split('\n')) {
        if (line.startsWith('event: ')) event = line.slice(7);
        else if (line.startsWith('data: ')) data += line.slice(6);
      }
      return { event, data: data ? JSON.parse(data) : null };
    });
}

async function* gen(events: SseEvent[]) {
  for (const ev of events) yield ev;
}

function makeDeps(events: SseEvent[] | (() => AsyncGenerator<SseEvent>)) {
  const payloads: unknown[] = [];
  const zense: AnthropicDeps['zense'] = {
    async listModels() {
      return MODELS;
    },
    resolveModel(models, name) {
      const q = name.trim().toLowerCase();
      const norm = (x: string) => x.toLowerCase().replace(/-\d{8}$/, '').replace(/[^a-z0-9]/g, '');
      const want = norm(q);
      return (
        models.find((m) =>
          [m.key, m.modelName, m.displayName].some((v) => {
            const s = String(v);
            return s.toLowerCase() === q || norm(s) === want || norm(s.split('/').pop() ?? s) === want;
          }),
        ) ?? null
      );
    },
    async createConversation(payload) {
      payloads.push(payload);
      return { id: 'conv-abc' };
    },
    streamMessage() {
      return typeof events === 'function' ? events() : gen(events);
    },
  };
  return { deps: { zense } as AnthropicDeps, payloads };
}

const okEvents: SseEvent[] = [
  { code: 1, data: {} },
  { code: 2, data: { value: 'think' } },
  { code: 3, data: { value: 'Hel' } },
  { code: 3, data: { value: 'lo' } },
  { code: 4, data: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12, reasoning_tokens: 1 } },
  { code: 0, data: {} },
];

test('validateAnthropicRequest and message conversion', () => {
  const req = validateAnthropicRequest({
    model: 'claude-opus-5.5',
    system: [{ type: 'text', text: 'Be terse.' }],
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'Hi' }] },
      { role: 'assistant', content: [{ type: 'thinking', thinking: 'hidden' }, { type: 'text', text: 'Hello' }] },
      { role: 'user', content: 'Bye' },
    ],
  });
  assert.equal(req.stream, false);
  const msgs = anthropicToPromptMessages(req);
  assert.deepEqual(msgs, [
    { role: 'system', content: 'Be terse.' },
    { role: 'user', content: 'Hi' },
    { role: 'assistant', content: 'Hello' },
    { role: 'user', content: 'Bye' },
  ]);
  const simple = validateAnthropicRequest({ model: 'zack', messages: [{ role: 'user', content: 'hi' }] });
  assert.deepEqual(anthropicToPromptMessages(simple), [{ role: 'user', content: 'hi' }]);

  assert.throws(() => validateAnthropicRequest(null), HttpError);
  assert.throws(() => validateAnthropicRequest({ messages: [] }), HttpError);
  assert.throws(() => validateAnthropicRequest({ model: 'zack', messages: [] }), HttpError);
  assert.throws(
    () => anthropicToPromptMessages(validateAnthropicRequest({ model: 'zack', messages: [{ role: 'tool', content: 'x' }] })),
    (e: unknown) => e instanceof HttpError && e.status === 400,
  );
  assert.throws(
    () =>
      anthropicToPromptMessages(
        validateAnthropicRequest({
          model: 'zack',
          messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', data: 'x' } }] }],
        }),
      ),
    (e: unknown) => e instanceof HttpError && e.status === 400 && e.param === 'messages',
  );
  assert.ok(countAnthropicTokens({ model: 'zack', messages: [{ role: 'user', content: 'hello world' }] }).input_tokens > 0);
});

test('resolveAnthropicEffort maps thinking budget to allowed effort', () => {
  const req = validateAnthropicRequest({
    model: 'claude-opus-5.5',
    messages: [{ role: 'user', content: 'x' }],
    thinking: { type: 'enabled', budget_tokens: 1024 },
  });
  assert.equal(resolveAnthropicEffort(MODELS[1]!, req), 'low');
  const big = validateAnthropicRequest({
    model: 'claude-opus-5.5',
    messages: [{ role: 'user', content: 'x' }],
    thinking: { type: 'enabled', budget_tokens: 20000 },
  });
  assert.equal(resolveAnthropicEffort(MODELS[1]!, big), 'high');
  const noEfforts = validateAnthropicRequest({
    model: 'zack',
    messages: [{ role: 'user', content: 'x' }],
    thinking: { type: 'enabled', budget_tokens: 1024 },
  });
  assert.equal(resolveAnthropicEffort(MODELS[0]!, noEfforts), undefined);
});

test('non-stream response has thinking + text content blocks and usage', async () => {
  const { deps, payloads } = makeDeps(okEvents);
  const res = new FakeRes();
  await handleAnthropicMessages(
    {
      model: 'claude-opus-5.5',
      max_tokens: 256,
      system: 'sys',
      messages: [{ role: 'user', content: 'hi' }],
      thinking: { type: 'enabled', budget_tokens: 1024 },
    },
    deps,
    res.asRes(),
    new AbortController().signal,
  );
  assert.equal(res.statusCode, 200);
  assert.match(String(res.headers['content-type']), /application\/json/);
  const body = JSON.parse(res.body);
  assert.equal(body.type, 'message');
  assert.equal(body.role, 'assistant');
  assert.equal(body.model, 'claude-opus-5.5');
  assert.match(body.id, /^msg_/);
  assert.deepEqual(body.content, [
    { type: 'thinking', thinking: 'think', signature: '' },
    { type: 'text', text: 'Hello' },
  ]);
  assert.equal(body.stop_reason, 'end_turn');
  assert.equal(body.stop_sequence, null);
  assert.deepEqual(body.usage, { input_tokens: 10, output_tokens: 2 });
  assert.equal((payloads[0] as any).modelKey, 'claudeOpus55');
  assert.equal((payloads[0] as any).reasoningEffort, 'low');
});

test('non-stream without reasoning has only text block', async () => {
  const { deps } = makeDeps([
    { code: 3, data: { value: 'Hi' } },
    { code: 4, data: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4, reasoning_tokens: 0 } },
    { code: 0, data: {} },
  ]);
  const res = new FakeRes();
  await handleAnthropicMessages(
    { model: 'zack', messages: [{ role: 'user', content: 'hi' }] },
    deps,
    res.asRes(),
    new AbortController().signal,
  );
  const body = JSON.parse(res.body);
  assert.deepEqual(body.content, [{ type: 'text', text: 'Hi' }]);
});

test('stream emits Anthropic event sequence with thinking then text', async () => {
  const { deps } = makeDeps(okEvents);
  const res = new FakeRes();
  await handleAnthropicMessages(
    { model: 'claude-opus-5.5', messages: [{ role: 'user', content: 'hi' }], stream: true },
    deps,
    res.asRes(),
    new AbortController().signal,
  );
  assert.equal(res.statusCode, 200);
  assert.match(String(res.headers['content-type']), /text\/event-stream/);
  const events = parseAnthropicSse(res.body);
  assert.deepEqual(
    events.map((e) => e.event),
    [
      'message_start',
      'content_block_start',
      'content_block_delta',
      'content_block_stop',
      'content_block_start',
      'content_block_delta',
      'content_block_delta',
      'content_block_stop',
      'message_delta',
      'message_stop',
    ],
  );
  assert.equal(events[0]!.data.message.role, 'assistant');
  assert.equal(events[0]!.data.message.model, 'claude-opus-5.5');
  assert.match(events[0]!.data.message.id, /^msg_/);
  assert.deepEqual(events[1]!.data.content_block, { type: 'thinking', thinking: '' });
  assert.equal(events[2]!.data.index, 0);
  assert.deepEqual(events[2]!.data.delta, { type: 'thinking_delta', thinking: 'think' });
  assert.equal(events[3]!.data.index, 0);
  assert.equal(events[4]!.data.index, 1);
  assert.deepEqual(events[4]!.data.content_block, { type: 'text', text: '' });
  assert.equal(events[5]!.data.index, 1);
  assert.deepEqual(events[5]!.data.delta, { type: 'text_delta', text: 'Hel' });
  assert.deepEqual(events[6]!.data.delta, { type: 'text_delta', text: 'lo' });
  assert.equal(events[7]!.data.index, 1);
  const msgDelta = events[8]!.data;
  assert.equal(msgDelta.delta.stop_reason, 'end_turn');
  assert.deepEqual(msgDelta.usage, { input_tokens: 10, output_tokens: 2 });
  assert.deepEqual(events[9]!.data, { type: 'message_stop' });
});

test('stream without reasoning starts with a text content block at index 0', async () => {
  const { deps } = makeDeps([
    { code: 3, data: { value: 'Hi' } },
    { code: 0, data: {} },
  ]);
  const res = new FakeRes();
  await handleAnthropicMessages(
    { model: 'zack', messages: [{ role: 'user', content: 'hi' }], stream: true },
    deps,
    res.asRes(),
    new AbortController().signal,
  );
  const events = parseAnthropicSse(res.body);
  assert.equal(events[0]!.event, 'message_start');
  assert.equal(events[1]!.event, 'content_block_start');
  assert.equal(events[1]!.data.index, 0);
  assert.equal(events[1]!.data.content_block.type, 'text');
  const delta = events.find((e) => e.event === 'content_block_delta')!;
  assert.deepEqual(delta.data.delta, { type: 'text_delta', text: 'Hi' });
  assert.equal(events[events.length - 1]!.event, 'message_stop');
});

test('pre-stream 98 rejects with 402; mid-stream failure emits error event', async () => {
  {
    const { deps } = makeDeps([{ code: 1, data: {} }, { code: 98, data: { error: 'InsufficientCredit' } }]);
    const res = new FakeRes();
    await assert.rejects(
      () =>
        handleAnthropicMessages(
          { model: 'zack', messages: [{ role: 'user', content: 'x' }], stream: true },
          deps,
          res.asRes(),
          new AbortController().signal,
        ),
      (e: unknown) => e instanceof HttpError && e.status === 402,
    );
    assert.equal(res.headers['content-type'], undefined);
  }
  {
    const { deps } = makeDeps([
      { code: 3, data: { value: 'part' } },
      { code: 98, data: { error: 'InsufficientCredit' } },
    ]);
    const res = new FakeRes();
    await handleAnthropicMessages(
      { model: 'zack', messages: [{ role: 'user', content: 'x' }], stream: true },
      deps,
      res.asRes(),
      new AbortController().signal,
    );
    const events = parseAnthropicSse(res.body);
    const err = events.find((e) => e.event === 'error');
    assert.ok(err);
    assert.equal(err!.data.type, 'error');
    assert.match(err!.data.error.message, /InsufficientCredit/);
    assert.equal(events.some((e) => e.event === 'message_stop'), false);
  }
});

test('incomplete upstream stream emits Anthropic error event', async () => {
  const { deps } = makeDeps([{ code: 3, data: { value: 'partial' } }]);
  const res = new FakeRes();
  await handleAnthropicMessages(
    { model: 'zack', messages: [{ role: 'user', content: 'x' }], stream: true },
    deps,
    res.asRes(),
    new AbortController().signal,
  );
  const events = parseAnthropicSse(res.body);
  const err = events.find((e) => e.event === 'error');
  assert.ok(err);
  assert.equal(err!.data.error.type, 'api_error');
  assert.equal(events.some((e) => e.event === 'message_stop'), false);
});

test('unknown model rejects with 400 model_not_found', async () => {
  const { deps } = makeDeps([]);
  await assert.rejects(
    () =>
      handleAnthropicMessages(
        { model: 'does-not-exist', messages: [{ role: 'user', content: 'x' }] },
        deps,
        new FakeRes().asRes(),
        new AbortController().signal,
      ),
    (e: unknown) => e instanceof HttpError && e.status === 400 && e.code === 'model_not_found',
  );
});
