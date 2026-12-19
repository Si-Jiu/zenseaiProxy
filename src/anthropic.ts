import type { ServerResponse } from 'node:http';
import { buildPrompt } from './prompt.ts';
import {
  HttpError,
  buildZensePayload,
  extractError,
  mapError,
  prefetchStreamStart,
  toUsage,
  upstreamError,
} from './openai.ts';
import type { ChatDeps, Usage } from './openai.ts';
import type { SseEvent, ZenseModel } from './zense.ts';

export { HttpError } from './openai.ts';

export type AnthropicDeps = ChatDeps;

export interface AnthropicRequest {
  model: string;
  messages: unknown;
  system?: unknown;
  stream: boolean;
  max_tokens?: number;
  thinking?: { type?: string; budget_tokens?: number };
}

export function validateAnthropicRequest(body: unknown): AnthropicRequest {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'Request body must be a JSON object');
  }
  const b = body as Record<string, unknown>;
  if (typeof b.model !== 'string' || b.model.trim() === '') {
    throw new HttpError(400, 'model: Field required', 'invalid_request_error', {
      param: 'model',
      code: 'missing_model',
    });
  }
  if (!Array.isArray(b.messages)) {
    throw new HttpError(400, 'messages: Field required', 'invalid_request_error', {
      param: 'messages',
      code: 'missing_messages',
    });
  }
  if (b.messages.length === 0) {
    throw new HttpError(400, 'messages: at least one message is required', 'invalid_request_error', {
      param: 'messages',
      code: 'invalid_messages',
    });
  }
  if (b.stream !== undefined && typeof b.stream !== 'boolean') {
    throw new HttpError(400, 'stream must be a boolean', 'invalid_request_error', { param: 'stream' });
  }
  if (b.max_tokens !== undefined && (typeof b.max_tokens !== 'number' || !Number.isFinite(b.max_tokens))) {
    throw new HttpError(400, 'max_tokens must be a number', 'invalid_request_error', { param: 'max_tokens' });
  }
  let thinking: AnthropicRequest['thinking'];
  if (b.thinking !== undefined && b.thinking !== null) {
    if (typeof b.thinking !== 'object' || Array.isArray(b.thinking)) {
      throw new HttpError(400, 'thinking must be an object', 'invalid_request_error', { param: 'thinking' });
    }
    const t = b.thinking as Record<string, unknown>;
    thinking = {
      ...(typeof t.type === 'string' ? { type: t.type } : {}),
      ...(typeof t.budget_tokens === 'number' ? { budget_tokens: t.budget_tokens } : {}),
    };
  }
  return {
    model: b.model.trim(),
    messages: b.messages,
    stream: b.stream === true,
    ...(b.system !== undefined ? { system: b.system } : {}),
    ...(typeof b.max_tokens === 'number' ? { max_tokens: b.max_tokens } : {}),
    ...(thinking ? { thinking } : {}),
  };
}

function extractTextBlocks(content: unknown, param: string): string {
  if (content === null || content === undefined) return '';
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) {
    throw new HttpError(400, `${param}: expected string or array of content blocks`, 'invalid_request_error', {
      param,
    });
  }
  const parts: string[] = [];
  for (let i = 0; i < content.length; i++) {
    const block = content[i] as { type?: unknown; text?: unknown } | null;
    if (block === null || typeof block !== 'object') {
      throw new HttpError(400, `${param}[${i}] must be an object`, 'invalid_request_error', { param });
    }
    if (block.type === 'thinking' || block.type === 'redacted_thinking') continue;
    if (block.type !== 'text') {
      throw new HttpError(
        400,
        `Unsupported content block type "${String(block.type)}": only text blocks are supported`,
        'invalid_request_error',
        { param },
      );
    }
    if (typeof block.text !== 'string') {
      throw new HttpError(400, `${param}[${i}].text must be a string`, 'invalid_request_error', { param });
    }
    parts.push(block.text);
  }
  return parts.join('\n');
}

export function anthropicToPromptMessages(req: AnthropicRequest): Array<{ role: string; content: string }> {
  const out: Array<{ role: string; content: string }> = [];
  if (req.system !== undefined && req.system !== null) {
    out.push({ role: 'system', content: extractTextBlocks(req.system, 'system') });
  }
  if (!Array.isArray(req.messages) || req.messages.length === 0) {
    throw new HttpError(400, 'messages: at least one message is required', 'invalid_request_error', {
      param: 'messages',
      code: 'invalid_messages',
    });
  }
  for (let i = 0; i < req.messages.length; i++) {
    const msg = req.messages[i] as { role?: unknown; content?: unknown } | null;
    if (msg === null || typeof msg !== 'object') {
      throw new HttpError(400, `messages[${i}] must be an object`, 'invalid_request_error', { param: 'messages' });
    }
    if (msg.role !== 'user' && msg.role !== 'assistant') {
      throw new HttpError(
        400,
        `messages[${i}].role: Unsupported role "${String(msg.role)}"`,
        'invalid_request_error',
        { param: 'messages' },
      );
    }
    out.push({ role: msg.role, content: extractTextBlocks(msg.content, 'messages') });
  }
  return out;
}

export function resolveAnthropicEffort(model: ZenseModel, req: AnthropicRequest): string | undefined {
  const thinking = req.thinking;
  if (!thinking || thinking.type !== 'enabled') return undefined;
  const allowed = Array.isArray(model.reasoningEfforts) ? model.reasoningEfforts : [];
  if (allowed.length === 0) return undefined;
  const budget = typeof thinking.budget_tokens === 'number' ? thinking.budget_tokens : 4096;
  const wanted = budget <= 2048 ? 'low' : budget <= 8192 ? 'medium' : 'high';
  const match = allowed.find((e) => typeof e === 'string' && e.toLowerCase() === wanted);
  if (match) return match;
  const def = model.reasoningDefaultEffort;
  if (typeof def === 'string') {
    const d = allowed.find((e) => typeof e === 'string' && e.toLowerCase() === def.toLowerCase());
    if (d) return d;
  }
  return undefined;
}

export function countAnthropicTokens(body: unknown): { input_tokens: number } {
  const req = validateAnthropicRequest(body);
  let text: string;
  try {
    text = buildPrompt(anthropicToPromptMessages(req));
  } catch (err) {
    throw mapError(err);
  }
  return { input_tokens: Math.max(1, Math.ceil(text.length / 4)) };
}

export function anthropicErrorType(status: number): string {
  switch (status) {
    case 400:
    case 402:
    case 422:
      return 'invalid_request_error';
    case 401:
      return 'authentication_error';
    case 403:
      return 'permission_error';
    case 404:
      return 'not_found_error';
    case 413:
      return 'request_too_large';
    case 429:
      return 'rate_limit_error';
    case 529:
      return 'overloaded_error';
    default:
      return 'api_error';
  }
}

export function anthropicErrorPayload(
  status: number,
  message: string,
): { type: 'error'; error: { type: string; message: string } } {
  return { type: 'error', error: { type: anthropicErrorType(status), message } };
}

export function sendAnthropicError(res: ServerResponse, status: number, message: string): void {
  if (res.headersSent) {
    if (!res.writableEnded) res.end();
    return;
  }
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(anthropicErrorPayload(status, message)));
}

function writeSseEvent(res: ServerResponse, event: string, data: unknown): void {
  if (res.writableEnded || res.destroyed) return;
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

export async function handleAnthropicMessages(
  body: unknown,
  deps: AnthropicDeps,
  res: ServerResponse,
  signal: AbortSignal,
): Promise<void> {
  const req = validateAnthropicRequest(body);

  let promptText: string;
  try {
    promptText = buildPrompt(anthropicToPromptMessages(req));
  } catch (err) {
    throw mapError(err);
  }

  let models: ZenseModel[];
  try {
    models = await deps.zense.listModels();
  } catch (err) {
    throw mapError(err);
  }
  const model = deps.zense.resolveModel(models, req.model);
  if (!model) {
    throw new HttpError(400, `model: ${req.model} is not a valid model`, 'invalid_request_error', {
      param: 'model',
      code: 'model_not_found',
    });
  }

  const effort = resolveAnthropicEffort(model, req);
  const payload = buildZensePayload(model, promptText, effort);

  let conversationId: string;
  try {
    conversationId = (await deps.zense.createConversation(payload, signal)).id;
  } catch (err) {
    throw mapError(err);
  }
  const id = `msg_${conversationId}`;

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
    await runAnthropic(req, gen, first, res, signal, id);
  } finally {
    try {
      await gen.return(undefined);
    } catch {
      // ignore
    }
  }
}

async function runAnthropic(
  req: AnthropicRequest,
  gen: AsyncGenerator<SseEvent>,
  first: IteratorResult<SseEvent>,
  res: ServerResponse,
  signal: AbortSignal,
  id: string,
): Promise<void> {
  const isStream = req.stream;

  let openType: 'thinking' | 'text' | null = null;
  let blockIndex = -1;
  let nextIndex = 0;
  const closeBlock = () => {
    if (openType === null) return;
    writeSseEvent(res, 'content_block_stop', { type: 'content_block_stop', index: blockIndex });
    openType = null;
  };
  const ensureBlock = (type: 'thinking' | 'text') => {
    if (openType === type) return;
    closeBlock();
    blockIndex = nextIndex++;
    openType = type;
    writeSseEvent(res, 'content_block_start', {
      type: 'content_block_start',
      index: blockIndex,
      content_block: type === 'thinking' ? { type: 'thinking', thinking: '' } : { type: 'text', text: '' },
    });
  };
  const endWithError = (err: HttpError) => {
    closeBlock();
    writeSseEvent(res, 'error', anthropicErrorPayload(err.status, err.message));
    if (!res.writableEnded && !res.destroyed) res.end();
  };

  if (isStream) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    writeSseEvent(res, 'message_start', {
      type: 'message_start',
      message: {
        id,
        type: 'message',
        role: 'assistant',
        model: req.model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      },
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
          ensureBlock('thinking');
          writeSseEvent(res, 'content_block_delta', {
            type: 'content_block_delta',
            index: blockIndex,
            delta: { type: 'thinking_delta', thinking: v },
          });
        }
      }
    } else if (ev.code === 3) {
      const v = ev.data?.value;
      if (typeof v === 'string' && v) {
        content += v;
        if (isStream) {
          ensureBlock('text');
          writeSseEvent(res, 'content_block_delta', {
            type: 'content_block_delta',
            index: blockIndex,
            delta: { type: 'text_delta', text: v },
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
        endWithError(mapped);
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
      endWithError(failure);
      return;
    }
    throw failure;
  }

  if (!sawTerminal) {
    const incomplete = upstreamError(502, 'Upstream stream ended before completion', {
      code: 'stream_incomplete',
    });
    if (isStream) {
      endWithError(incomplete);
      return;
    }
    throw incomplete;
  }

  const usagePayload = {
    input_tokens: usage?.prompt_tokens ?? 0,
    output_tokens: usage?.completion_tokens ?? 0,
  };

  if (isStream) {
    if (res.writableEnded || res.destroyed) return;
    closeBlock();
    writeSseEvent(res, 'message_delta', {
      type: 'message_delta',
      delta: { stop_reason: 'end_turn', stop_sequence: null },
      usage: usagePayload,
    });
    writeSseEvent(res, 'message_stop', { type: 'message_stop' });
    res.end();
    return;
  }

  const contentBlocks: Array<Record<string, unknown>> = [];
  if (reasoning) contentBlocks.push({ type: 'thinking', thinking: reasoning, signature: '' });
  contentBlocks.push({ type: 'text', text: content });

  const response = {
    id,
    type: 'message',
    role: 'assistant',
    model: req.model,
    content: contentBlocks,
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: usagePayload,
  };
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(response));
}
