# zenseai OpenAI-compatible proxy Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Expose the logged-in zenseai.io account as an OpenAI-compatible Chat Completions API on localhost.

**Architecture:** Zero-runtime-dependency Node.js v26 TypeScript service (`node src/server.ts`, native type stripping). Modules: config, token manager (refresh-cookie rotation), zenseai HTTP/SSE client, prompt serializer, OpenAI translation layer, `node:http` server. Stateless multi-turn: each request creates a zenseai conversation, then streams via `POST /api/conversations/{id}`.

**Tech Stack:** Node.js v26 (native TS, `node:http`, global `fetch`, Web Streams), `node --test`, `tsc --noEmit` (+ devDependency `@types/node`).

**Spec:** `docs/superpowers/specs/2026-12-19-zenseai-openai-proxy-design.md`

## Global Constraints

- Zero runtime dependencies; only devDependencies (`@types/node`).
- Node >= 22.18, run TS directly with `node src/*.ts`; imports use explicit `.ts` extensions; erasable syntax only (no enums, no parameter properties).
- zenseai base default `https://app.zenseai.io`; API prefix `/api`.
- Token refresh: `POST /api/auth/refresh` with Cookie `refreshToken=<rt>`, body `{}`; response JSON `{token}` + `Set-Cookie` rotating `refreshToken` and `token`; JWT exp cached with 60 s skew; single-flight; 401 retry once.
- Auth file `.data/auth.json` mode 0600, dir 0700; never log token/cookie values.
- Error envelope: `{"error":{"message", "type", "param", "code"}}`.
- SSE event codes: 0 end, 1 request echo, 2 reasoning, 3 text (`data.value`), 4 token count, 11 message info, 98 credit error, 99 error.
- Not a git repo: skip commit steps unless the user later asks for git.

## Review Focus

- Upstream SSE chunk boundary splits mid-event / mid-UTF-8 — parser must buffer across reads and flush trailing block.
- Token refresh race (many concurrent requests with expired JWT) — exactly one refresh, rotation persisted before resolving.
- Client disconnect mid-stream — abort upstream request, no unhandled rejection, no leaking interval/reader.
- `reasoning_effort` on models without `reasoningEfforts` — must not 400 (ignore), but invalid value on reasoning model → 400.
- Upstream non-2xx on stream call after create, and SSE code 98 mid-stream — proper HTTP status (pre-stream) vs SSE error event (mid-stream).

---

### Task 1: Scaffolding + config

**Files:** Create `package.json`, `tsconfig.json`, `src/config.ts`, `test/config.test.ts`.

**Produces:** `Config {port, host, zenseBase, authFile, apiKey: string|null, modelsTtlMs, requestTimeoutMs}`; `loadConfig(env?, cwd?): Config`.

- [ ] Test: defaults (port 8787, host 127.0.0.1, base `https://app.zenseai.io`, authFile `<cwd>/.data/auth.json`, apiKey null), env overrides, empty API_KEY → null.
- [ ] Implement `loadConfig`; run `node --test test/config.test.ts`.

### Task 2: TokenManager

**Files:** Create `src/auth.ts`, `test/auth.test.ts`.

**Produces:** `class TokenManager { constructor({authFile, baseUrl, fetchImpl?, now?, refreshSkewSec?}); getToken(): Promise<string>; invalidate(token?: string): void }`; `class AuthError extends Error {}`; `saveAuthFile(authFile, refreshToken)` helper.

- [ ] Tests: reads refreshToken from auth file and posts with Cookie; persists rotated `refreshToken` from `Set-Cookie` (atomic write, 0600); caches token per `exp` claim; refreshes when within 60 s of expiry; single-flight concurrent getToken (one fetch); invalidate forces refresh; missing file / non-2xx → AuthError.
- [ ] Implement; run `node --test test/auth.test.ts`.

### Task 3: Prompt builder

**Files:** Create `src/prompt.ts`, `test/prompt.test.ts`.

**Produces:** `class PromptError extends Error {}`; `buildPrompt(messages: unknown): string` — validates array, roles `system|developer|user|assistant`, content string | array of `{type:'text', text}` parts | null; single user message passes through verbatim; otherwise blocks `System: ...` / `User: ...` / `Assistant: ...` joined by `\n\n` (developer→System); non-text content part or unsupported role → PromptError.

- [ ] Tests for each rule above; run `node --test test/prompt.test.ts`.

### Task 4: ZenseClient

**Files:** Create `src/zense.ts`, `test/zense.test.ts`.

**Produces:** `interface ZenseModel {key, displayName, modelName, credit?, reasoningEfforts?: string[], reasoningDefaultEffort?: string|null, provider?: {key,name}}`; `interface SseEvent {code: number; message?: string; data?: any}`; `class ZenseApiError extends Error {status: number; body?: unknown}`; `class ZenseClient {constructor({baseUrl, tokens, fetchImpl?, modelsTtlMs?, now?}); listModels(force?): Promise<ZenseModel[]>; resolveModel(models, name: string): ZenseModel | null; createConversation(payload, signal?): Promise<{id: string}>; streamMessage(conversationId, payload, signal?): AsyncGenerator<SseEvent>; getConversation(id, signal?): Promise<unknown>}`.

- [ ] Tests: listModels unwraps `{statusCode, data}` and caches within TTL; resolve matches key/modelName/displayName case-insensitive, null otherwise; createConversation Bearer header + unwraps `data`; 401 → invalidate + retry once; streamMessage parses SSE split across arbitrary chunk boundaries including trailing buffer; non-2xx on stream → ZenseApiError with status; JSON parse failures in one block skipped.
- [ ] Implement; run `node --test test/zense.test.ts`.

### Task 5: OpenAI translation layer

**Files:** Create `src/openai.ts`, `test/openai.test.ts`.

**Produces:** `class HttpError extends Error {status, type, code?, param?}`; `validateChatRequest(body: unknown)`; `resolveReasoningEffort(model, requested?)`; `buildZensePayload(model, promptText, effort?): ConversationPayload`; `handleChatCompletions(body, deps: {zense: ZenseClient}, res: ServerResponse, signal: AbortSignal): Promise<void>`.

- [ ] Tests (mock ZenseClient / ReadableStream): model_not_found 400; invalid request 400; reasoning effort ignored when model has none, validated against list otherwise; stream emits role chunk, content deltas, reasoning_content deltas, finish chunk, optional usage chunk (`stream_options.include_usage`), `[DONE]`; non-stream returns `chat.completion` with content/reasoning/usage; code 98 → 402 non-stream / SSE error event stream; upstream HTTP error status mapped (4xx passthrough else 502); abort signal propagates to upstream.
- [ ] Implement; run `node --test test/openai.test.ts`.

### Task 6: HTTP server

**Files:** Create `src/server.ts`, `test/server.test.ts`.

**Produces:** `createServer({config, zense}): http.Server`; entrypoint starts when run directly (`import.meta.main` / `process.argv[1]` check).

- [ ] Tests (ephemeral port): `/health`; `/v1/models` OpenAI list; optional API key rejection 401 and acceptance; `/v1/chat/completions` non-stream + stream end-to-end with mocked ZenseClient; 404 route; malformed JSON → 400; CORS preflight.
- [ ] Implement; run `node --test test/server.test.ts` and full `node --test test/`.

### Task 7: Auth export script, README, live smoke test

**Files:** Create `scripts/export-auth.cjs`, `README.md`.

- [ ] `export-auth.cjs` connects CDP `127.0.0.1:9222`, reads `.zenseai.io` `refreshToken` cookie, writes `.data/auth.json` (0600) atomically, prints length only.
- [ ] README: login → export-auth → `node src/server.ts` → curl examples → env vars → notes/limits.
- [ ] Run `tsc --noEmit`; start server; live smoke: `/v1/models`, non-stream and stream chat with `zack`, verify `[DONE]` and content.
