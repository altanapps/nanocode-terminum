# nanocode-terminum

A durable [nanocode](https://github.com/nanocodexyz/nanocode) agent server for [Terminum Cloud](https://terminum.cloud),
with a single-page web chat at `/`. Built on [nanocode-ts](https://github.com/nanocodexyz/nanocode-ts) (the Rust SDK
compiled to WebAssembly) with its Postgres journal (`nanocode-ts/postgres`). The container is stateless; every session
lives in Postgres, so a restart, a redeploy or a second instance resumes any session and finishes any unfinished turn
from its last checkpoint.

## Web chat

`GET /` serves `public/index.html` with no build step. The page asks for `AGENT_TOKEN` once and keeps it in
`localStorage`, then lists sessions, starts new ones, shows turn history and sends prompts with a client-generated
`request_id`. A `202` response is polled at `GET /v1/sessions/:id/turns/:request_id`. Replies are rendered as markdown
after HTML escaping (no raw HTML from the model is inserted). The layout is a session sidebar plus a transcript and
composer; below 800px the sidebar becomes a drawer.

## API (bearer `AGENT_TOKEN`)

```
GET  /                                     web chat (no auth; token is entered in the page)
GET  /healthz                              no auth; checks the database; includes provider and model
GET  /v1/info                              {provider, model}
GET  /v1/sessions                          list sessions (title is the first prompt)
POST /v1/sessions                          {"instructions"?, "model"?}  -> {"session_id"}
POST /v1/sessions/:id/turns                {"prompt", "request_id"?}    -> 200 done | 202 still running
GET  /v1/sessions/:id/turns/:request_id    resumes driving if needed    -> 200 | 202
GET  /v1/sessions/:id                      config + turns (prompt, status, final_message)
```

A turn is driven inside the request for up to `DRIVE_MS` (270 s, under Terminum's 300 s request limit). A longer turn
returns 202; poll `GET .../turns/:request_id`, which continues it. Re-POSTing the same `request_id` is idempotent: the
recorded result is returned without a second model call.

## Configuration

| Variable | Required | Meaning |
| --- | --- | --- |
| `DATABASE_URL` | yes | Provided by Terminum when a Postgres database is attached (Cloud SQL unix-socket URL; tested with that form) |
| `AGENT_TOKEN` | yes | Bearer token for the API and the chat page (secret). `ALLOW_PUBLIC=1` disables auth: do not |
| `MODEL_PROVIDER` | no | `claude` (default) or `openai` (nanocode Codex provider) |
| `ANTHROPIC_API_KEY` | if claude, unless a subscription token is set | Anthropic API key (secret) |
| `CLAUDE_CODE_OAUTH_TOKEN` | if claude, unless an API key is set | Claude plan OAuth token (secret). Sent as `Authorization: Bearer` with `subscription: true`, so nanocode-ts uses the Claude subscription wire format and the `oauth-2025-04-20` beta ([Claude docs](https://nanocode.xyz/docs/models/claude)). The endpoint is `/v1/messages?beta=true`. If both this and `ANTHROPIC_API_KEY` are set, the subscription token is used |
| `ANTHROPIC_BASE_URL` | no | Messages API base, default `https://api.anthropic.com/v1` |
| `OPENAI_API_KEY` | if openai | OpenAI-compatible key (secret). For NEAR AI, set this to the NEAR key |
| `OPENAI_BASE_URL` | no | Responses API base, default `https://api.openai.com/v1`. For NEAR AI, use `https://cloud-api.near.ai/v1` |
| `MODEL` | no | Overrides the default model (`claude-sonnet-5-5` or `gpt-6-luna`). `NANOCODE_MODEL` is accepted as a fallback |
| `DRIVE_MS`, `RECOVER_MS`, `PG_POOL`, `MAX_PROMPT_CHARS`, `NANOCODE_SCHEMA` | no | tuning |

The process starts only when the selected provider's credential is present: `OPENAI_API_KEY` for `openai`, and either
`ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN` for `claude`. A Claude credential is not enough to start in `openai`
mode, and the reverse is also true.

## Tests (need a Postgres)

```sh
npm install
TEST_DATABASE_URL=postgres://postgres@127.0.0.1:5432/postgres npm test
```

`npm test` runs:

- `test/smoke.mjs` — chat page, session listing, a turn, then SIGKILL + restart + idempotency
- `test/provider.mjs` — missing-key startup, `MODEL` override, and a Codex turn against a Responses mock
- `test/crash.mjs` — SIGKILL mid-model-call, then recovery

All three use mock model endpoints, so they need no real API key.

## Limits

- Code Mode and workspace tools are off in this server (`workspace_tools: none`, `code_mode: false`). Replies are
  chat turns, not a host shell.
- Cloud Run gives CPU only while a request is in flight (Terminum sets `cpuIdle: true`), so recovery of an abandoned
  turn runs at boot and whenever any request arrives, not continuously. A model call in flight when the process dies
  is re-issued (at-least-once).
- There is no native NEAR AI plugin. `MODEL_PROVIDER=openai` plus `OPENAI_BASE_URL=https://cloud-api.near.ai/v1` and
  `OPENAI_API_KEY` set to the NEAR key is the supported path (Responses API, `store: false`).
