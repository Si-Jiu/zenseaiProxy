# zenseai OpenAI-compatible proxy — design

Date: 2026-12-19
Status: awaiting approval

## Intent and why

Expose the user's logged-in zenseai.io account as an OpenAI-compatible Chat Completions API on
localhost so existing OpenAI clients (Cherry Studio, Cursor, LobeChat, etc.) can use the 47 models
available on zenseai, including their credit-based billing.

## Goals

- `GET /v1/models` — list zenseai models in OpenAI format (id = zenseai `modelKey`).
- `POST /v1/chat/completions` — supports `stream: true|false`, maps zenseai SSE events to OpenAI
  SSE chunks (`chat.completion.chunk`) and non-stream `chat.completion` JSON, including usage.
- Model resolution accepts zenseai `key` (`claudeOpus55`), `modelName` (`anthropic/claude-opus-5.5`),
  or display name (case-insensitive); unknown model → OpenAI-style 400 `model_not_found`.
- Prompt building: stateless — a new zenseai conversation per request. OpenAI `messages`
  (system/developer/user/assistant, string or text-part content) are serialized into one prompt.
  Single user message is passed through verbatim.
- Token lifecycle: persist `refreshToken` in `.data/auth.json` (mode 0600), refresh via
  `POST /api/auth/refresh`, persist rotated `refreshToken` from `Set-Cookie`, cache the JWT until
  ~60 s before `exp`, single-flight refresh, retry once on 401.
- Reasoning: forward optional `reasoning_effort` when the model lists it in `reasoningEfforts`;
  emit zenseai reasoning deltas (`code 2`) as `delta.reasoning_content` (OpenAI chunks and
  non-stream `message.reasoning_content`).
- Error mapping: zenseai `code 98` → 402 insufficient credits; `code 99` → SSE error event /
  502; HTTP errors surface as OpenAI-shaped `{"error":{...}}`.
- Optional `API_KEY` env: if set, require `Authorization: Bearer <API_KEY>` on `/v1/*`.
- `GET /health` — process liveness + whether a token is cached (no secrets).

## Non-goals (v1)

- No stateful conversation mapping (every request is a fresh zenseai conversation).
- No image/file attachments (`prompt.files` left empty; non-text content parts rejected with 400).
- No transparent web-app reverse proxy, no web UI, no multi-account pool, no usage dashboard.
- No function/tool calling passthrough.

## Constraints

- Auth requires a live `refreshToken` from the user's zenseai login; the existing Playwright
  profile `.pw-profile` holds it and a helper script exports it to `.data/auth.json` without
  printing it.
- zenseai API is `https://app.zenseai.io/api/*`; responses include rate-limit headers
  (`x-ratelimit-limit-global: 20`) which are surfaced as warnings only.
- Node.js v26 runs TypeScript directly (type stripping); no build step. `tsc --noEmit` is used
  for type checking only; zero runtime npm dependencies (`node:http`, global `fetch`).

## Approaches

1. **Single Node/TS HTTP service with native fetch (chosen)** — tiny, zero deps, native streaming,
   easy to run with `node src/server.ts` or systemd/pm2.
2. Python FastAPI + httpx — rejected by user choice of stack.
3. Transparent reverse proxy of app.zenseai.io — rejected; user chose OpenAI-compatible API.

## Architecture (files)

- `src/config.ts` — env parsing: `PORT` (8787), `HOST` (127.0.0.1), `ZENSE_BASE`
  (`https://app.zenseai.io`), `AUTH_FILE` (`.data/auth.json`), `API_KEY` (optional),
  `MODELS_TTL_MS` (600000).
- `src/auth.ts` — `TokenManager`: load/save auth file, `getToken()`, single-flight refresh,
  rotation persistence, `invalidate()`.
- `src/zense.ts` — `ZenseClient`: `listModels()` (cached), `createConversation(payload)`,
  `streamMessage(conversationId, payload, signal)` yielding parsed SSE objects, `checkCredits()`.
- `src/prompt.ts` — `buildPrompt(messages)` → `{ text, unsupportedParts }`; role labels and
  serialization.
- `src/openai.ts` — request validation, model resolution, streaming/non-streaming translation.
- `src/server.ts` — `node:http` server, routing, API key auth, error envelope.
- `scripts/launch-login.cjs` (exists) + `scripts/export-auth.cjs` — extract `refreshToken`
  from the logged-in CDP browser into `.data/auth.json` (never echoed).
- `test/*.test.ts` — `node --test`: auth token rotation/single-flight with mock fetch,
  prompt builder, model resolution, SSE→OpenAI translation (mock stream), server endpoints.

## State/flow

Request → resolve model → build prompt → `POST /api/conversations` (create, JSON) →
`POST /api/conversations/{id}` (SSE) → map events:
- `code 1` → ignore (request echo)
- `code 2` → reasoning delta (`data.value`, or `duration_ms` marks reasoning done)
- `code 3` → content delta (`data.value`)
- `code 4` → usage (prompt/completion/total tokens; reasoning tokens)
- `code 11` → capture message_id/conversation_id (expose `id` and optional `x_conversation_id`)
- `code 7/8/9/14/16/17` → ignore in v1
- `code 0` → finish_reason `stop`, emit `[DONE]`
- `code 98`/`99` → error

Non-stream: accumulate deltas, return `chat.completion` with `usage` and `finish_reason: "stop"`.

## Open items resolved by proposer (calls made)

- `model` in response = requested model string; `id` = `chatcmpl-<zenseai message_id or conversation_id>`.
- Client abort signal aborts both upstream calls.
- Unknown request fields ignored (matching OpenAI tolerance); `max_tokens`/`temperature` accepted but
  not forwarded (zenseai payload supports neither).
- Concurrency: token refresh guarded by a single in-flight promise.

## Extension: Anthropic Messages API (added 2026-12-19)

- `POST /v1/messages` — Anthropic Messages API shape: request `{model, messages, system?, max_tokens?, stream?, thinking?}`;
  non-stream response `{id:"msg_<conversationId>", type:"message", role:"assistant", model, content:[thinking?, text],
  stop_reason:"end_turn", stop_sequence:null, usage:{input_tokens, output_tokens}}`; streaming emits
  `message_start`, `content_block_start/delta/stop` (`thinking_delta`/`text_delta`), `message_delta`, `message_stop`,
  or `error` events mid-stream. Unsupported content block types (image/tool_use/tool_result) return 400.
- `POST /v1/messages/count_tokens` — returns `{input_tokens}` estimated as `ceil(prompt_chars / 4)`.
- Auth: accepts `x-api-key` (Anthropic convention) or `Authorization: Bearer`; `anthropic-version` is ignored.
- Model resolution tolerates Anthropic-style ids by normalizing case/punctuation and stripping trailing `-YYYYMMDD`
  dates (e.g. `claude-opus-5.5-20260101` → `claudeOpus55`).
- `thinking: {type:"enabled", budget_tokens}` maps to `reasoningEffort` when the model lists reasoning efforts
  (≤2048 → low, ≤8192 → medium, >8192 → high; falls back to `reasoningDefaultEffort`, else omitted).
- Errors use Anthropic envelope `{"type":"error","error":{"type","message"}}`; statuses map to
  invalid_request_error/authentication_error/permission_error/not_found_error/request_too_large/rate_limit_error/api_error.
