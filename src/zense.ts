export interface ZenseModel {
  key: string;
  displayName: string;
  modelName: string;
  credit?: number;
  reasoningEfforts?: string[];
  reasoningDefaultEffort?: string | null;
  provider?: { key?: string; name?: string };
  [k: string]: unknown;
}

export interface SseEvent {
  code: number;
  message?: string;
  data?: Record<string, unknown>;
}

export interface ConversationPayload {
  type: 'DIRECT';
  prompt: { text: string; files: unknown[] };
  locale: string;
  modelKey: string;
  reasoningEffort?: string;
  [k: string]: unknown;
}

export class ZenseApiError extends Error {
  status: number;
  body?: unknown;
  code?: number;

  constructor(message: string, status: number, body?: unknown, code?: number) {
    super(message);
    this.name = 'ZenseApiError';
    this.status = status;
    this.body = body;
    if (code !== undefined) this.code = code;
  }
}

export interface TokenProvider {
  getToken(): Promise<string>;
  invalidate(token?: string): void;
}

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface ZenseClientOptions {
  baseUrl: string;
  tokens: TokenProvider;
  fetchImpl?: FetchLike;
  modelsTtlMs?: number;
  now?: () => number;
}

function unwrap(json: unknown): unknown {
  if (
    json !== null &&
    typeof json === 'object' &&
    'statusCode' in json &&
    typeof (json as { statusCode?: unknown }).statusCode === 'number' &&
    'data' in json
  ) {
    return (json as { data: unknown }).data;
  }
  return json;
}

function parseSseBlock(block: string): SseEvent | null {
  const dataLines: string[] = [];
  for (const line of block.split('\n')) {
    if (line.startsWith('data:')) {
      dataLines.push(line.slice(5).replace(/^ /, ''));
    }
  }
  if (dataLines.length === 0) return null;
  try {
    const parsed = JSON.parse(dataLines.join('\n')) as { code?: unknown; message?: unknown; data?: unknown };
    if (parsed === null || typeof parsed !== 'object' || typeof parsed.code !== 'number') return null;
    const ev: SseEvent = { code: parsed.code };
    if (typeof parsed.message === 'string') ev.message = parsed.message;
    if (parsed.data !== undefined) ev.data = parsed.data as Record<string, unknown>;
    return ev;
  } catch {
    return null;
  }
}

export class ZenseClient {
  private readonly baseUrl: string;
  private readonly tokens: TokenProvider;
  private readonly fetchImpl: FetchLike;
  private readonly modelsTtlMs: number;
  private readonly now: () => number;
  private modelsCache: { models: ZenseModel[]; fetchedAt: number } | null = null;

  constructor(opts: ZenseClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '');
    this.tokens = opts.tokens;
    this.fetchImpl = opts.fetchImpl ?? ((input, init) => fetch(input, init));
    this.modelsTtlMs = opts.modelsTtlMs ?? 600000;
    this.now = opts.now ?? (() => Date.now());
  }

  async listModels(force = false): Promise<ZenseModel[]> {
    if (!force && this.modelsCache && this.now() - this.modelsCache.fetchedAt < this.modelsTtlMs) {
      return this.modelsCache.models;
    }
    const data = await this.requestJson('/api/models', { method: 'GET' });
    if (!Array.isArray(data)) {
      throw new ZenseApiError('Unexpected /api/models response shape', 502);
    }
    const models = data.filter(
      (m): m is ZenseModel => m !== null && typeof m === 'object' && typeof (m as { key?: unknown }).key === 'string',
    );
    if (models.length === 0) {
      throw new ZenseApiError('zenseai returned an empty model list', 502);
    }
    this.modelsCache = { models, fetchedAt: this.now() };
    return models;
  }

  resolveModel(models: ZenseModel[], name: string): ZenseModel | null {
    const q = name.trim().toLowerCase();
    if (!q) return null;
    const exact =
      models.find((m) => m.key.toLowerCase() === q) ??
      models.find((m) => typeof m.modelName === 'string' && m.modelName.toLowerCase() === q) ??
      models.find((m) => typeof m.displayName === 'string' && m.displayName.toLowerCase() === q);
    if (exact) return exact;

    // Tolerant fallback for Anthropic-style ids (e.g. "claude-opus-5.5-20260101").
    const norm = (s: string) =>
      s
        .toLowerCase()
        .replace(/\[[^\]]*\]\s*$/, '')
        .replace(/-\d{8}$/, '')
        .replace(/[^a-z0-9]/g, '');
    const want = norm(q);
    if (!want) return null;
    const matches = (val: unknown): boolean => {
      if (typeof val !== 'string') return false;
      if (norm(val) === want) return true;
      const bare = val.split('/').pop() ?? val;
      return norm(bare) === want;
    };
    return (
      models.find((m) => matches(m.key)) ??
      models.find((m) => matches(m.modelName)) ??
      models.find((m) => matches(m.displayName)) ??
      null
    );
  }

  async createConversation(payload: ConversationPayload, signal?: AbortSignal): Promise<{ id: string }> {
    const data = await this.requestJson(
      '/api/conversations',
      { method: 'POST', body: JSON.stringify(payload) },
      signal,
    );
    const id = (data as { id?: unknown } | null)?.id;
    if (typeof id !== 'string' || id === '') {
      throw new ZenseApiError('zenseai conversation response missing id', 502, data);
    }
    return { id };
  }

  async getConversation(id: string, signal?: AbortSignal): Promise<unknown> {
    return this.requestJson(`/api/conversations/${encodeURIComponent(id)}`, { method: 'GET' }, signal);
  }

  async *streamMessage(
    conversationId: string,
    payload: ConversationPayload,
    signal?: AbortSignal,
  ): AsyncGenerator<SseEvent> {
    const res = await this.fetchWithAuth(
      `/api/conversations/${encodeURIComponent(conversationId)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
        body: JSON.stringify(payload),
      },
      signal,
    );
    if (!res.ok) {
      throw await this.errorFromResponse(res, `POST /api/conversations/${conversationId}`);
    }
    if (!res.body) {
      throw new ZenseApiError('zenseai stream response had no body', 502);
    }
    const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
    if (!contentType.includes('text/event-stream')) {
      const err = await this.errorFromResponse(res, `POST /api/conversations/${conversationId}`);
      throw new ZenseApiError(
        `Unexpected content-type "${contentType || 'none'}" from zenseai stream`,
        502,
        err.body,
      );
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx: number;
        while ((idx = buf.indexOf('\n\n')) !== -1) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const ev = parseSseBlock(block);
          if (ev) yield ev;
        }
      }
      buf += decoder.decode();
      if (buf.trim()) {
        const ev = parseSseBlock(buf);
        if (ev) yield ev;
      }
    } finally {
      try {
        await reader.cancel();
      } catch {
        // ignore cancel errors
      }
    }
  }

  private async requestJson(path: string, init: RequestInit, signal?: AbortSignal): Promise<unknown> {
    const res = await this.fetchWithAuth(path, init, signal);
    if (!res.ok) {
      throw await this.errorFromResponse(res, `${init.method ?? 'GET'} ${path}`);
    }
    let text: string;
    try {
      text = await res.text();
    } catch (err) {
      throw new ZenseApiError(`Failed reading zenseai response: ${(err as Error).message}`, 502);
    }
    try {
      return unwrap(JSON.parse(text));
    } catch {
      throw new ZenseApiError('zenseai returned invalid JSON', 502, text.slice(0, 500));
    }
  }

  private async fetchWithAuth(path: string, init: RequestInit, signal?: AbortSignal, retry = true): Promise<Response> {
    const token = await this.tokens.getToken();
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${token}`);
    if (init.body !== undefined && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, { ...init, headers, signal });
    if (res.status === 401 && retry) {
      this.tokens.invalidate(token);
      try {
        await res.body?.cancel();
      } catch {
        // ignore
      }
      return this.fetchWithAuth(path, init, signal, false);
    }
    return res;
  }

  private async errorFromResponse(res: Response, label: string): Promise<ZenseApiError> {
    let body: unknown;
    try {
      const text = await res.text();
      try {
        body = JSON.parse(text);
      } catch {
        body = text.slice(0, 500);
      }
    } catch {
      body = undefined;
    }
    const msg =
      (body as { message?: unknown } | null)?.message ??
      (body as { error?: unknown } | null)?.error ??
      `HTTP ${res.status}`;
    return new ZenseApiError(`zenseai API ${label} failed: ${typeof msg === 'string' ? msg : 'error'}`, res.status, body);
  }
}
