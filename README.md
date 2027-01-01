# ai-gateway

A Node.js/TypeScript AI gateway for Dify/OpenAI-compatible routing.

## What works now

- OpenAI-compatible `POST /v1/chat/completions`
- Anthropic-compatible `POST /v1/messages` (Claude Code ingress, see below)
- OpenAI-compatible `GET /v1/models`
- Dify bridge for blocking + streaming chat
- Model registry in `config/models.json` (see below), with prefix routing as fallback:
  - registry exact match first (optional `upstreamModel` rename)
  - `dify-app` / `dify/*` -> `dify`
  - `claude*` -> `anthropic`
  - `ollama/<model>` -> `ollama`, `llama/<model>` -> `llama-server` (prefix stripped)
  - fallback -> registry `defaultProvider` (default `openai`)
- Local providers: Ollama (`http://127.0.0.1:11434`) and llama.cpp llama-server
  (`http://127.0.0.1:8080`), OpenAI-compatible, blocking + streaming, on by default
- JWT dev login endpoint for local testing (opt-in, `ENABLE_DEV_LOGIN=true`)
- Local JSON persistence for:
  - conversations
  - messages
  - usage records
- Local + upstream conversation continuation:
  - `gateway_conversation_id` for local conversation restore
  - `conversation_id` for upstream Dify continuation
- Token counting with `tiktoken`
- Context budget estimation + compression metadata for Cline-style clients

## Anthropic ingress (Claude Code on local models)

`POST /v1/messages` accepts Anthropic-format requests and routes them
through the model registry to a local provider (merged from
claude-local-proxy). Point Claude Code at the gateway:

```bash
export ANTHROPIC_BASE_URL=http://127.0.0.1:3000
# Credential is sent as x-api-key. Use a gateway JWT, or set
# GATEWAY_API_KEY on the gateway and use that value here.
# (ANTHROPIC_AUTH_TOKEN=<same> also works; it is sent as Bearer.)
export ANTHROPIC_API_KEY=<gateway JWT or GATEWAY_API_KEY>
claude
```

Routing: a `claude*` model name means "the client thinks it is talking to
Claude", so it goes to `ANTHROPIC_INGRESS_PROVIDER` (default `ollama`)
with `ANTHROPIC_INGRESS_FALLBACK_MODEL` (default `qwen2.5:7b`) — not to
Anthropic cloud. Naming a registry model (e.g. `qwen2.5:7b`) or an
`ollama/<model>` prefix routes as usual, and `ANTHROPIC_INGRESS_MODEL`
pins every request to one registry id. Auth matches the rest of `/v1/*`:
open unless `REQUIRE_AUTH=true`, then a valid JWT or `GATEWAY_API_KEY`
(via `x-api-key` or Bearer) is required.

Concurrency is bounded by `MAX_INFLIGHT` (default 1) with FIFO queueing —
one local GPU does not run parallel generations faster, and queueing beats
429s that clients retry into worse contention.

Limitation: text only. Tool definitions are ignored and the model cannot
emit `tool_use` blocks, so Claude Code gets chat rather than agentic tool
execution for now.

## Current storage model

This project currently uses **local JSON storage**, not PostgreSQL.

Default file:

```bash
data/local-store.json
```

This keeps the setup minimal while building out token-aware context management.

## Quick start

```bash
cp .env.example .env
pnpm install
pnpm dev
```

## Environment

See `.env.example` for the full list. Highlights:

```bash
# If unset (or left as "change-me"), a random secret is generated at startup
# and tokens stop verifying after a restart. Set it for stable tokens.
JWT_SECRET=...

# Dev login mints an admin JWT with no credentials; local testing only.
ENABLE_DEV_LOGIN=false

# When true, /v1/* without a valid JWT returns 401. Default off.
REQUIRE_AUTH=false

# Optional static key accepted as Bearer or x-api-key (for Claude Code).
# GATEWAY_API_KEY=

# Anthropic ingress: concurrency bound and local routing defaults.
MAX_INFLIGHT=1
# ANTHROPIC_INGRESS_MODEL=qwen2.5:7b
# ANTHROPIC_INGRESS_PROVIDER=ollama
# ANTHROPIC_INGRESS_FALLBACK_MODEL=qwen2.5:7b

# Local providers (enabled by default; *_ENABLED=false to disable).
OLLAMA_BASE_URL=http://127.0.0.1:11434
LLAMA_SERVER_BASE_URL=http://127.0.0.1:8080

# Model registry path (default ./config/models.json when present).
# MODELS_CONFIG_PATH=./config/models.json
```

Required for Dify routing: `DIFY_BASE_URL` and `DIFY_API_KEY`.
Optional: `PORT`, `DIFY_TIMEOUT_MS`, `LOCAL_STORE_PATH`,
`OPENAI_BASE_URL`/`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`.

## Model registry

`config/models.json` maps client-facing model ids to providers:

```json
{
  "defaultProvider": "openai",
  "models": [
    { "id": "gpt-4o-mini", "provider": "openai", "owned_by": "openai-compatible" },
    { "id": "qwen2.5:7b", "provider": "ollama" },
    { "id": "autoglm", "provider": "llama-server", "upstreamModel": "autoglm-phone-9b" }
  ]
}
```

`GET /v1/models` lists exactly these entries. Without the file, built-in
defaults (`dify-app`, `claude-3-5-sonnet`, `gpt-4o-mini`) are used.
Unregistered models still route by prefix (`ollama/...`, `claude...`, ...).

## Dev login

Disabled by default. Start with `ENABLE_DEV_LOGIN=true`, then get a JWT for
local testing:

```bash
curl -X POST http://localhost:3000/auth/dev-login
```

Use the returned `accessToken` as:

```bash
Authorization: Bearer <token>
```

## OpenAI-compatible usage

### List models

```bash
curl http://localhost:3000/v1/models \
  -H "Authorization: Bearer <token>"
```

### Blocking chat

```bash
curl -X POST http://localhost:3000/v1/chat/completions \
  -H "Authorization: Bearer <token>" \
  -H 'Content-Type: application/json' \
  -d '{
    "model": "dify-app",
    "messages": [
      {"role": "user", "content": "hello"}
    ]
  }'
```

### Streaming chat

```bash
curl -N -X POST http://localhost:3000/v1/chat/completions \
  -H "Authorization: Bearer <token>" \
  -H 'Content-Type: application/json' \
  -d '{
    "model": "dify-app",
    "stream": true,
    "messages": [
      {"role": "user", "content": "hello"}
    ]
  }'
```

## Conversation continuation

The gateway supports two IDs:

- `conversation_id`: upstream Dify conversation id
- `gateway_conversation_id`: local ai-gateway conversation id

Send both back on the next request to restore local history and continue the upstream Dify session.

Example:

```json
{
  "model": "dify-app",
  "conversation_id": "upstream-conv-id",
  "gateway_conversation_id": "local-conv-id",
  "messages": [
    {"role": "user", "content": "continue"}
  ]
}
```

## Token debug / compression metadata

Responses may include:

```json
{
  "token_debug": {
    "compressed": false,
    "originalMessageCount": 1,
    "historicalMessageCount": 2,
    "mergedMessageCount": 3,
    "finalMessageCount": 3,
    "restoredFromConversation": "local-conv-id",
    "restoredUpstreamConversationId": "upstream-conv-id",
    "before": {
      "inputTokens": 57,
      "reservedOutputTokens": 512,
      "modelLimit": 16000,
      "availableContextTokens": 15488,
      "remainingInputBudget": 15431,
      "compressionThreshold": 12390
    },
    "after": {
      "inputTokens": 57,
      "reservedOutputTokens": 512,
      "modelLimit": 16000,
      "availableContextTokens": 15488,
      "remainingInputBudget": 15431,
      "compressionThreshold": 12390
    },
    "compressionSummaryTokens": 0,
    "pinnedFactsCount": 0,
    "droppedMessageCount": 0,
    "keptRecentTurns": 0
  }
}
```

This is intended for client-side debugging and context-budget tuning.

## Query APIs

### List conversations

```bash
curl http://localhost:3000/v1/conversations \
  -H "Authorization: Bearer <token>"
```

### Get one conversation

```bash
curl http://localhost:3000/v1/conversations/<gateway_conversation_id> \
  -H "Authorization: Bearer <token>"
```

### Usage summary

```bash
curl http://localhost:3000/v1/usage \
  -H "Authorization: Bearer <token>"
```

## Cline setup

Use ai-gateway as an OpenAI-compatible endpoint:

- Base URL: `http://127.0.0.1:3000/v1`
- API Key: JWT from `/auth/dev-login` (start with `ENABLE_DEV_LOGIN=true`)
- Model: `dify-app`

Recommended request metadata for context tuning:

```json
{
  "metadata": {
    "modelLimit": 16000,
    "reservedOutputTokens": 1024
  }
}
```

## Tests

```bash
pnpm test        # node:test via tsx; covers routing, JWT auth, local providers
pnpm typecheck   # needs `pnpm prisma:generate` first (Prisma client types)
```

## Notes

- Streaming currently forwards upstream chunks as OpenAI-style SSE chunks.
- Dify upstream reasoning / hidden-thought style output is **not filtered** right now by request.
- PostgreSQL/Prisma schema remains in the repo, but runtime persistence is currently local-first.

## Next sensible steps

- Make compression parameters configurable
- Add real API key auth
- Add optional PostgreSQL adapter behind a storage interface
- Add better streaming final metadata / usage handling
- Add provider fallback / retry policies
