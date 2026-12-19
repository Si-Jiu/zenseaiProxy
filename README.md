# zenseai-proxy

把已登录的 zenseai.io 账号暴露为 **OpenAI 兼容 API**（`/v1/models`、`/v1/chat/completions`，支持流式 SSE），可直接接入 Cherry Studio、Cursor、LobeChat 等客户端。

零运行时依赖：Node.js v26 原生运行 TypeScript（`node src/server.ts`）。

## 使用步骤

### 1. 登录并导出 refreshToken

```bash
# 启动带持久化 profile 的可视化 Chromium（CDP 9222），在窗口里登录 https://app.zenseai.io
node scripts/launch-login.cjs

# 登录成功后（浏览器保持打开），导出 refreshToken 到 .data/auth.json（权限 0600，不回显）
node scripts/export-auth.cjs
```

### 2. 启动服务

```bash
node src/server.ts
# zenseai proxy listening on http://127.0.0.1:8787
```

### 3. 调用

```bash
# 模型列表（id 为 zenseai modelKey，也接受 modelName / 显示名作为 model 参数）
curl http://127.0.0.1:8787/v1/models

# 非流式
curl http://127.0.0.1:8787/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{"model":"zack","messages":[{"role":"user","content":"用一句话介绍你自己"}]}'

# 流式
curl -N http://127.0.0.1:8787/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{"model":"claudeOpus55","messages":[{"role":"user","content":"hi"}],"stream":true,"stream_options":{"include_usage":true}}'
```

客户端里 Base URL 填 `http://127.0.0.1:8787/v1`，API Key 随便填（若未设置 `API_KEY`）。

### Anthropic Messages API 格式

同时提供 Anthropic 原生格式，可直接供 Claude Code 等支持自定义 `ANTHROPIC_BASE_URL` 的客户端使用：

```bash
# 非流式（x-api-key 或 Authorization: Bearer 均可）
curl http://127.0.0.1:8787/v1/messages \
  -H 'Content-Type: application/json' \
  -H 'x-api-key: unused' \
  -H 'anthropic-version: 2023-06-01' \
  -d '{"model":"claude-opus-5.5","max_tokens":256,"messages":[{"role":"user","content":"hi"}]}'

# 流式（message_start / content_block_delta / message_stop 等标准事件）
curl -N http://127.0.0.1:8787/v1/messages \
  -H 'Content-Type: application/json' \
  -d '{"model":"claudeOpus55","max_tokens":256,"stream":true,"messages":[{"role":"user","content":"hi"}]}'

# token 估算
curl http://127.0.0.1:8787/v1/messages/count_tokens \
  -H 'Content-Type: application/json' \
  -d '{"model":"claudeOpus55","messages":[{"role":"user","content":"hello world"}]}'
```

- 支持 `system`（字符串或 text 块数组）、text/thinking 内容块、`thinking: {type:"enabled", budget_tokens}` 映射到 `reasoningEffort`；图片/工具块暂不支持（返回 400）。
- 模型名容忍 Anthropic 风格：`claude-opus-5.5`、`claude-opus-5.5-20260101` 都会解析到 `claudeOpus55`。
- 流式响应：reasoning 映射为 `thinking` 内容块（`thinking_delta`），正文为 `text` 内容块（`text_delta`）。
- 错误返回 Anthropic 风格 `{"type":"error","error":{"type","message"}}`。

## 环境变量

| 变量 | 默认值 | 说明 |
|------|--------|------|
| `PORT` | `8787` | 监听端口 |
| `HOST` | `127.0.0.1` | 监听地址（对外暴露时建议同时设 `API_KEY`） |
| `ZENSE_BASE` | `https://app.zenseai.io` | 上游地址 |
| `AUTH_FILE` | `<cwd>/.data/auth.json` | refreshToken 存放路径 |
| `API_KEY` | 空 | 设置后 `/v1/*` 需 `Authorization: Bearer <API_KEY>` |
| `MODELS_TTL_MS` | `600000` | 模型列表缓存时间 |
| `REQUEST_TIMEOUT_MS` | `600000` | 预留请求超时配置 |
| `CORS_ORIGIN` | 空 | 允许的浏览器跨域来源（逗号分隔，如 `http://localhost:3000`；`*` 表示任意来源）。为空时拒绝所有带 `Origin` 的跨域请求 |
| `ALLOWED_HOSTS` | 空 | 允许的 `Host` 头（逗号分隔）。为空且绑定回环地址时仅允许 `localhost` / `127.0.0.1` / `[::1]` |

## 安全说明

- 服务默认**拒绝**任何带 `Origin` 头的跨源请求（返回 403 且不发送 CORS 头），并校验 `Host` 头以防止 DNS rebinding，避免任意网页在后台消耗你的 zenseai 额度。
- 如果要用浏览器里的网页客户端（如自建 Web UI）访问，需显式设置 `CORS_ORIGIN=http://你的前端地址`。
- 不要把 `HOST=0.0.0.0` 暴露到公网而不设置 `API_KEY`。
- `/health` 返回 `{"status":"ok","tokenCached":bool}`，可用来判断是否已缓存 JWT。

## 行为说明与限制

- **鉴权**：服务读取 `.data/auth.json` 的 `refreshToken`，调用 `POST /api/auth/refresh` 换取 JWT（24h），自动持久化上游通过 `Set-Cookie` 轮换的新 `refreshToken`；JWT 到期前 60 秒自动刷新，并发请求只触发一次刷新，上游 401 时自动重试一次。
- **无状态多轮**：每个请求都会新建一个 zenseai 会话；OpenAI `messages`（system/developer/user/assistant）按 `Role: content` 序列化成一段 prompt，单条 user 消息原样透传。
- **模型解析**：`model` 参数大小写不敏感地匹配 `key`、`modelName`、`displayName`；找不到返回 400 `model_not_found`。
- **推理**：支持 `reasoning_effort`（或 `reasoning.effort`），仅当模型配置了 `reasoningEfforts` 时校验并透传；推理内容以 `delta.reasoning_content` / `message.reasoning_content` 返回。
- **用量**：流式在 `stream_options.include_usage: true` 时输出 usage chunk；非流式总是返回 usage（含 `completion_tokens_details.reasoning_tokens`）。
- **错误映射**：zenseai SSE code 98（额度不足）→ 402 `insufficient_quota`；code 99 → 502 `upstream_error`。流式请求在写出响应头前会先跳过元数据事件，若首个有效事件就是 98/99 仍返回对应 HTTP 状态码；若内容已开始输出则发送 SSE error 事件。上游流在未收到结束事件（code 0）前断开时按 502/SSE `upstream_error` 处理；上游非 SSE 的 200 响应同样视为 502。上游 4xx 透传（402/429 带对应 type），5xx 归为 502。
- **不支持（v1）**：图片/文件附件、工具调用透传、有状态会话映射、额度不足自动切换模型。
- 注意 zenseai 有请求限流（响应头 `x-ratelimit-limit-global: 20`），高并发可能被上游拒绝。

## 开发

```bash
node --test test/    # 57 个单元/集成测试
tsc --noEmit         # 类型检查
```
