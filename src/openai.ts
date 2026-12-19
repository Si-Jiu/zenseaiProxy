import type { ServerResponse } from 'node:http';
import { AuthError } from './auth.ts';
import { PromptError, buildPrompt } from './prompt.ts';
import { ZenseApiError } from './zense.ts';
import type { ConversationPayload, SseEvent, ZenseClient, ZenseModel } from './zense.ts';

export class HttpError extends Error {
  status: number;
  type: string;
  param: string | null;
  code: string | null;

  constructor(
    status: number,
    message: string,
    type = 'invalid_request_error',
    opts?: { param?: string | null; code?: string | null },
  ) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.type = type;
    this.param = opts?.param ?? null;
    this.code = opts?.code ?? null;
  }
}

export interface ChatCompletionRequest {
  model: string;
  messages: unknown;
  stream: boolean;
  stream_options: { include_usage: boolean };
  reasoning_effort?: string;
  reasoning?: { effort?: string };
}

export interface ChatDeps {
  zense: Pick<ZenseClient, 'listModels' | 'resolveModel' | 'createConversation' | 'streamMessage'>;
}

export interface Usage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  completion_tokens_details: { reasoning_tokens: number };
}

export function validateChatRequest(body: unknown): ChatCompletionRequest {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'Request body must be a JSON object');
  }
  const b = body as Record<string, unknown>;
  if (typeof b.model !== 'string' || b.model.trim() === '') {
    throw new HttpError(400, 'You must provide a model parameter', 'invalid_request_error', {
      param: 'model',
      code: 'missing_model',
    });
  }
  if (!Array.isArray(b.messages)) {
    throw new HttpError(400, 'messages must be a non-empty array', 'invalid_request_error', {
      param: 'messages',
      code: 'missing_messages',
    });
  }
  if (b.stream !== undefined && typeof b.stream !== 'boolean') {
    throw new HttpError(400, 'stream must be a boolean', 'invalid_request_error', { param: 'stream' });
  }
  let includeUsage = false;
  if (b.stream_options !== undefined && b.stream_options !== null) {
    if (typeof b.stream_options !== 'object' || Array.isArray(b.stream_options)) {
      throw new HttpError(400, 'stream_options must be an object', 'invalid_request_error', {
        param: 'stream_options',
      });
    }
    const so = b.stream_options as Record<string, unknown>;
    if (so.include_usage !== undefined && typeof so.include_usage !== 'boolean') {
      throw new HttpError(400, 'stream_options.include_usage must be a boolean', 'invalid_request_error', {
        param: 'stream_options.include_usage',
      });
    }
    includeUsage = so.include_usage === true;
  }
  let reasoningEffort: string | undefined;
  if (b.reasoning_effort !== undefined && b.reasoning_effort !== null) {
    if (typeof b.reasoning_effort !== 'string') {
      throw new HttpError(400, 'reasoning_effort must be a string', 'invalid_request_error', {
        param: 'reasoning_effort',
      });
    }
    reasoningEffort = b.reasoning_effort;
  }
  let reasoning: { effort?: string } | undefined;
  if (b.reasoning !== undefined && b.reasoning !== null) {
    if (typeof b.reasoning !== 'object' || Array.isArray(b.reasoning)) {
      throw new HttpError(400, 'reasoning must be an object', 'invalid_request_error', { param: 'reasoning' });
    }
    const r = b.reasoning as Record<string, unknown>;
    if (r.effort !== undefined && r.effort !== null) {
      if (typeof r.effort !== 'string') {
        throw new HttpError(400, 'reasoning.effort must be a string', 'invalid_request_error', {
          param: 'reasoning.effort',
        });
      }
      reasoning = { effort: r.effort };
    }
  }
  return {
    model: b.model.trim(),
    messages: b.messages,
    stream: b.stream === true,
    stream_options: { include_usage: includeUsage },
    ...(reasoningEffort !== undefined ? { reasoning_effort: reasoningEffort } : {}),
    ...(reasoning !== undefined ? { reasoning } : {}),
  };
}

export function resolveReasoningEffort(model: ZenseModel, requested?: string): string | undefined {
  if (requested === undefined || requested === null || String(requested).trim() === '') return undefined;
  const efforts = Array.isArray(model.reasoningEfforts) ? model.reasoningEfforts : [];
  if (efforts.length === 0) return undefined;
  const wanted = String(requested).trim().toLowerCase();
  const match = efforts.find((e) => typeof e === 'string' && e.toLowerCase() === wanted);
  if (!match) {
    throw new HttpError(
      400,
      `Unsupported reasoning_effort "${requested}" for model "${model.key}". Allowed: ${efforts.join(', ')}`,
      'invalid_request_error',
      { param: 'reasoning_effort', code: 'invalid_reasoning_effort' },
    );
  }
  return match;
}

export function buildZensePayload(model: ZenseModel, promptText: string, reasoningEffort?: string): ConversationPayload {
  return {
    type: 'DIRECT',
    prompt: { text: promptText, files: [] },
    locale: 'en',
    modelKey: model.key,
    ...(reasoningEffort ? { reasoningEffort } : {}),
  };
}

export function upstreamError(status: number, message: string, opts?: { param?: string | null; code?: string | null }): HttpError {
  if (status === 402) {
    return new HttpError(402, message, 'insufficient_quota', { ...opts, code: opts?.code ?? 'insufficient_quota' });
  }
  if (status === 429) {
    return new HttpError(429, message, 'rate_limit_error', { ...opts, code: opts?.code ?? 'rate_limit_exceeded' });
  }
  const type = status >= 500 ? 'upstream_error' : 'invalid_request_error';
  return new HttpError(status, message, type, opts);
}

export function mapError(err: unknown): HttpError {
  if (err instanceof HttpError) return err;
  if (err instanceof PromptError) {
    return new HttpError(400, err.message, 'invalid_request_error', { param: 'messages', code: 'invalid_messages' });
  }
  if (err instanceof ZenseApiError) {
    const status = err.status >= 400 && err.status < 500 ? err.status : 502;
    const bodyCode = (err.body as { code?: unknown } | null)?.code;
    return upstreamError(status, err.message, {
      code: typeof bodyCode === 'string' ? bodyCode : status >= 500 ? 'upstream_error' : undefined,
    });
  }
  if (err instanceof AuthError) {
    const status = err.status === 401 || err.status === 403 ? err.status : 502;
    if (status === 401) return new HttpError(401, err.message, 'authentication_error');
    if (status === 403) return new HttpError(403, err.message, 'permission_error');
    return new HttpError(502, err.message, 'upstream_error', { code: 'auth_failed' });
  }
  if ((err as { name?: string } | null)?.name === 'AbortError') {
    return new HttpError(499, 'Request aborted', 'invalid_request_error');
  }
  return new HttpError(502, (err as Error)?.message || 'Upstream error', 'upstream_error');
}

export function toUsage(data: Record<string, unknown> | undefined): Usage | null {
  if (!data) return null;
  const prompt = Number(data.prompt_tokens);
  const completion = Number(data.completion_tokens);
  const total = Number(data.total_tokens);
  if (!Number.isFinite(prompt) || !Number.isFinite(completion) || !Number.isFinite(total)) return null;
  const reasoning = Number(data.reasoning_tokens);
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: total,
    completion_tokens_details: { reasoning_tokens: Number.isFinite(reasoning) ? reasoning : 0 },
  };
}

const ZERO_USAGE: Usage = {
  prompt_tokens: 0,
  completion_tokens: 0,
  total_tokens: 0,
  completion_tokens_details: { reasoning_tokens: 0 },
};

export function extractError(ev: SseEvent): string {
  const err = ev.data?.error;
  if (typeof err === 'string' && err) return err;
  if (ev.message) return ev.message;
  return 'Upstream error';
}

function errorEvent(err: HttpError): Record<string, unknown> {
  return {
    error: {
      message: err.message,
      type: err.type,
      param: err.param,
      code: err.code,
    },
  };
}

function writeSse(res: ServerResponse, payload: unknown): void {
  if (res.writableEnded || res.destroyed) return;
  res.write(`data: ${typeof payload === 'string' ? payload : JSON.stringify(payload)}\n\n`);
}

export async function handleChatCompletions(
  body: unknown,
  deps: ChatDeps,
  res: ServerResponse,
  signal: AbortSignal,
): Promise<void> {
  const req = validateChatRequest(body);

  let models: ZenseModel[];
  try {
    models = await deps.zense.listModels();
  } catch (err) {
    throw mapError(err);
  }
  const model = deps.zense.resolveModel(models, req.model);
  if (!model) {
    throw new HttpError(400, `The model '${req.model}' does not exist`, 'invalid_request_error', {
      param: 'model',
      code: 'model_not_found',
    });
  }

  let promptText: string;
  try {
    promptText = buildPrompt(req.messages);
  } catch (err) {
    throw mapError(err);
  }

  const effort = resolveReasoningEffort(model, req.reasoning_effort ?? req.reasoning?.effort);
  const payload = buildZensePayload(model, promptText, effort);

  let conversationId: string;
  try {
    conversationId = (await deps.zense.createConversation(payload, signal)).id;
  } catch (err) {
    throw mapError(err);
  }
  const id = `chatcmpl-${conversationId}`;
  const created = Math.floor(Date.now() / 1000);

  const gen = deps.zense.streamMessage(conversationId, payload, signal);
  try {
    let first: IteratorResult<SseEvent>;
    try {
      first = await gen.next();
    } catch (err) {
      throw mapError(err);
    }
    if (req.stream) {
      first = await prefetchStreamStart(gen, first);
    }
    await runCompletion(req, gen, first, res, signal, { id, created });
  } finally {
    try {
      await gen.return(undefined);
    } catch {
      // ignore
    }
  }
}

const STREAM_EMIT_CODES = new Set([0, 2, 3, 4]);

// Advance past metadata-only events (request echo, message info, etc.) before
// committing to HTTP 200 on a streaming request, so early 98/99 errors can
// still be reported with a proper HTTP status.
export async function prefetchStreamStart(
  gen: AsyncGenerator<SseEvent>,
  first: IteratorResult<SseEvent>,
): Promise<IteratorResult<SseEvent>> {
  let cur = first;
  for (;;) {
    if (cur.done) return cur;
    const ev = cur.value;
    if (ev.code === 98) throw upstreamError(402, extractError(ev), { code: 'insufficient_quota' });
    if (ev.code === 99) throw upstreamError(502, extractError(ev), { code: 'upstream_error' });
    if (STREAM_EMIT_CODES.has(ev.code)) return cur;
    try {
      cur = await gen.next();
    } catch (err) {
      throw mapError(err);
    }
  }
}

interface CompletionMeta {
  id: string;
  created: number;
}

async function runCompletion(
  req: ChatCompletionRequest,
  gen: AsyncGenerator<SseEvent>,
  first: IteratorResult<SseEvent>,
  res: ServerResponse,
  signal: AbortSignal,
  meta: CompletionMeta,
): Promise<void> {
  const isStream = req.stream;
  const includeUsage = req.stream_options.include_usage;

  if (isStream) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    writeSse(res, {
      id: meta.id,
      object: 'chat.completion.chunk',
      created: meta.created,
      model: req.model,
      choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }],
    });
  }

  let content = '';
  let reasoning = '';
  let usage: Usage | null = null;
  let failure: HttpError | null = null;
  let sawTerminal = false;
  let cur: IteratorResult<SseEvent> | null = first;

  while (cur) {
    if (signal.aborted) break;
    if (cur.done) break;
    const ev = cur.value;
    cur = null;

    if (ev.code === 0) {
      sawTerminal = true;
      break;
    }
    if (ev.code === 2) {
      const v = ev.data?.value;
      if (typeof v === 'string' && v) {
        reasoning += v;
        if (isStream) {
          writeSse(res, {
            id: meta.id,
            object: 'chat.completion.chunk',
            created: meta.created,
            model: req.model,
            choices: [{ index: 0, delta: { reasoning_content: v }, finish_reason: null }],
          });
        }
      }
    } else if (ev.code === 3) {
      const v = ev.data?.value;
      if (typeof v === 'string' && v) {
        content += v;
        if (isStream) {
          writeSse(res, {
            id: meta.id,
            object: 'chat.completion.chunk',
            created: meta.created,
            model: req.model,
            choices: [{ index: 0, delta: { content: v }, finish_reason: null }],
          });
        }
      }
    } else if (ev.code === 4) {
      usage = toUsage(ev.data);
    } else if (ev.code === 98) {
      failure = upstreamError(402, extractError(ev), { code: 'insufficient_quota' });
      break;
    } else if (ev.code === 99) {
      failure = upstreamError(502, extractError(ev), { code: 'upstream_error' });
      break;
    }

    try {
      cur = await gen.next();
    } catch (err) {
      const mapped = mapError(err);
      if (isStream) {
        writeSse(res, errorEvent(mapped));
        if (!res.writableEnded && !res.destroyed) res.end();
        return;
      }
      throw mapped;
    }
  }

  if (signal.aborted) {
    if (!res.writableEnded && !res.destroyed) res.end();
    return;
  }

  if (failure) {
    if (isStream) {
      writeSse(res, errorEvent(failure));
      if (!res.writableEnded && !res.destroyed) res.end();
      return;
    }
    throw failure;
  }

  if (!sawTerminal) {
    const incomplete = upstreamError(502, 'Upstream stream ended before completion', {
      code: 'stream_incomplete',
    });
    if (isStream) {
      writeSse(res, errorEvent(incomplete));
      if (!res.writableEnded && !res.destroyed) res.end();
      return;
    }
    throw incomplete;
  }

  if (isStream) {
    if (res.writableEnded || res.destroyed) return;
    writeSse(res, {
      id: meta.id,
      object: 'chat.completion.chunk',
      created: meta.created,
      model: req.model,
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    });
    if (includeUsage) {
      writeSse(res, {
        id: meta.id,
        object: 'chat.completion.chunk',
        created: meta.created,
        model: req.model,
        choices: [],
        usage: usage ?? ZERO_USAGE,
      });
    }
    writeSse(res, '[DONE]');
    res.end();
    return;
  }

  const response = {
    id: meta.id,
    object: 'chat.completion',
    created: meta.created,
    model: req.model,
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          content,
          ...(reasoning ? { reasoning_content: reasoning } : {}),
        },
        finish_reason: 'stop',
      },
    ],
    usage: usage ?? ZERO_USAGE,
  };
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(response));
}
