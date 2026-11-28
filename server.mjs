// Durable nanocode agent server for Terminum Cloud.
//
// One nanocode-ts AgentRuntime per session, journaled in Postgres through `nanocode-ts/postgres`
// (schema "nanocode"). The process is stateless: any instance, or a restarted one, reopens a
// session from the database and finishes an unfinished turn from its last checkpoint.
//
//   GET  /                                     web chat (no auth; token is entered in the page)
//   GET  /healthz                              liveness + database check (no auth)
//   GET  /v1/info                              {provider, model}
//   GET  /v1/sessions                          [{session_id, created_at, turn_count, title}]
//   POST /v1/sessions                          {instructions?, model?}      -> {session_id}
//   POST /v1/sessions/:id/turns                {prompt, request_id?}        -> turn (200 done, 202 still running)
//   GET  /v1/sessions/:id/turns/:request_id    resumes the turn if needed   -> turn
//   GET  /v1/sessions/:id                      -> {session_id, config, turns: [...]}
//
// A prompt sent with a request_id is idempotent (nanocode records the result): retry the same
// POST after a timeout or a crash and you get the recorded result, not a second model call.
import http from 'node:http'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import postgres from 'postgres'
import { AgentRuntime, Contracts } from 'nanocode-ts'
import { Sql } from 'nanocode-ts/postgres'

const env = process.env
const DATABASE_URL = env.DATABASE_URL
const PORT = Number(env.PORT ?? 8080)
const TOKEN = env.AGENT_TOKEN
const SCHEMA = env.NANOCODE_SCHEMA ?? 'nanocode'
// Cloud Run on Terminum has a 300 s request timeout: stop driving a bit before it.
const DRIVE_MS = Number(env.DRIVE_MS ?? 270_000)
const MAX_PROMPT = Number(env.MAX_PROMPT_CHARS ?? 20_000)
const PAGE = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'public/index.html'))

const PROVIDER_RAW = (env.MODEL_PROVIDER ?? 'claude').trim().toLowerCase()
if (PROVIDER_RAW !== 'claude' && PROVIDER_RAW !== 'openai') {
  fail('MODEL_PROVIDER must be "claude" or "openai"')
}
const PROVIDER = PROVIDER_RAW
const DEFAULT_MODEL = PROVIDER === 'openai' ? 'gpt-6-luna' : 'claude-sonnet-5-5'
const MODEL = (env.MODEL || env.NANOCODE_MODEL || DEFAULT_MODEL).trim()
const CLAUDE_OAUTH = env.CLAUDE_CODE_OAUTH_TOKEN
const API_KEY = PROVIDER === 'openai' ? env.OPENAI_API_KEY : env.ANTHROPIC_API_KEY
// Claude subscription: CLAUDE_CODE_OAUTH_TOKEN is sent as Authorization: Bearer, with
// subscription:true so nanocode-ts uses the Claude plan wire format and oauth-2025-04-20 beta
// (https://nanocode.xyz/docs/models/claude; nanocode-ts wasm.rs subscription_compatibility).
// If both a subscription token and an API key are set, the subscription token wins.
const CLAUDE_SUBSCRIPTION = PROVIDER === 'claude' && Boolean(CLAUDE_OAUTH)
const BASE = (
  PROVIDER === 'openai'
    ? (env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1')
    : (env.ANTHROPIC_BASE_URL ?? 'https://api.anthropic.com/v1')
).replace(/\/$/, '')

if (!DATABASE_URL) fail('DATABASE_URL is required (provision a Terminum Postgres database)')
if (PROVIDER === 'openai' && !API_KEY) fail('OPENAI_API_KEY is required')
if (PROVIDER === 'claude' && !CLAUDE_OAUTH && !API_KEY) fail('ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN is required')
if (!TOKEN && env.ALLOW_PUBLIC !== '1') fail('AGENT_TOKEN is required (or ALLOW_PUBLIC=1)')
function fail(message) {
  console.error(JSON.stringify({ level: 'fatal', message }))
  process.exit(1)
}
const log = (event, fields = {}) => console.log(JSON.stringify({ event, ...fields }))
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// --- storage ---------------------------------------------------------------------------
// `journal` is nanocode's own SQL host (tables state_rows, log_turns, ... in schema nanocode).
// `app` is a plain client for this server's small index of sessions and turns.
const journal = Sql.open(DATABASE_URL, { schema: SCHEMA, max: Number(env.PG_POOL ?? 8) })
const app = postgres(DATABASE_URL, { max: 2, onnotice: () => {} })
await app.unsafe(`
  CREATE SCHEMA IF NOT EXISTS app;
  CREATE TABLE IF NOT EXISTS app.sessions (
    session_id TEXT PRIMARY KEY,
    config JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now());
  CREATE TABLE IF NOT EXISTS app.turns (
    session_id TEXT NOT NULL REFERENCES app.sessions,
    request_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'running',
    prompt TEXT,
    final_message TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (session_id, request_id));
  ALTER TABLE app.turns ADD COLUMN IF NOT EXISTS prompt TEXT;
  ALTER TABLE app.turns ADD COLUMN IF NOT EXISTS final_message TEXT;`)

const wasm = WebAssembly.compile(
  readFileSync(fileURLToPath(import.meta.resolve('nanocode-ts/nanocode_wasm.wasm'))),
)

// --- sessions --------------------------------------------------------------------------
const SCOPE = 'owner'
const live = new Map() // session_id -> { runtime, lock: Promise }

function agentConfig(session_id, config) {
  return {
    scope: SCOPE,
    session_id,
    provider: PROVIDER === 'openai' ? 'codex' : 'claude',
    model: config.model ?? MODEL,
    subscription: CLAUDE_SUBSCRIPTION,
    endpoint: PROVIDER === 'openai' ? BASE : `${BASE}/messages${CLAUDE_SUBSCRIPTION ? '?beta=true' : ''}`,
    workspace_tools: 'none',
    code_mode: false,
    ...(config.instructions ? { instructions: config.instructions } : {}),
  }
}

function authorize(request, signal) {
  const headers = new Headers(request.headers)
  if (PROVIDER === 'openai') headers.set('authorization', `Bearer ${API_KEY}`)
  else if (CLAUDE_SUBSCRIPTION) headers.set('authorization', `Bearer ${CLAUDE_OAUTH}`)
  else headers.set('x-api-key', API_KEY)
  return fetch(request.endpoint, {
    method: request.method,
    headers,
    body: request.body,
    redirect: 'error',
    signal,
  })
}

async function open(session_id) {
  const cached = live.get(session_id)
  if (cached && cached.runtime.reusable) return cached
  const [row] = await app`SELECT config FROM app.sessions WHERE session_id = ${session_id}`
  if (!row) return undefined
  const runtime = await AgentRuntime.instantiate(await wasm, journal, { published() {} })
  await runtime.open(agentConfig(session_id, row.config), { dispatch: authorize })
  const entry = { runtime, lock: cached?.lock ?? Promise.resolve() }
  live.set(session_id, entry)
  return entry
}

// One drive loop per session at a time; later callers queue behind it and see its result.
function exclusive(entry, work) {
  const run = entry.lock.then(work, work)
  entry.lock = run.catch(() => {})
  return run
}

const done = (status) => status === 'completed' || status === 'failed' || status === 'cancelled'
const view = (turn) =>
  turn && {
    request_id: turn.report.request_id,
    status: turn.report.status,
    ...(env.DEBUG_REPORT === '1' ? { report: turn.report } : {}),
    ...(typeof (turn.report.ok?.message ?? turn.report.final_message) === 'string'
      ? { final_message: turn.report.ok?.message ?? turn.report.final_message }
      : {}),
  }

async function settleTurn(session_id, request_id, turned) {
  if (!turned) return
  await app`UPDATE app.turns SET status = ${turned.status}, final_message = ${turned.final_message ?? null} WHERE session_id = ${session_id} AND request_id = ${request_id}`
}

// Drive pending turns until idle or the deadline. `retry` means the runtime must be reopened
// from its checkpoint, which is the durable resume path.
async function drive(session_id, deadline) {
  let entry = await open(session_id)
  return exclusive(entry, async () => {
    for (;;) {
      entry = live.get(session_id)?.runtime.reusable ? live.get(session_id) : await open(session_id)
      const next = (await entry.runtime.pending(SCOPE))[0]
      if (!next) {
        // Idle: settle the index rows of turns that finished while no one was watching.
        const pendingRows = await app`SELECT request_id FROM app.turns WHERE session_id = ${session_id} AND status NOT IN ('completed', 'failed', 'cancelled')`
        for (const { request_id } of pendingRows) {
          const turned = view(await entry.runtime.turn(SCOPE, request_id))
          if (turned && done(turned.status)) await settleTurn(session_id, request_id, turned)
        }
        return
      }
      if (Date.now() > deadline) return
      const driven = await entry.runtime.drive(next.report.request_id)
      if (driven.retry) {
        log('reopen', { session_id })
        live.delete(session_id)
        await sleep(200)
        continue
      }
      if (driven.finished) {
        const turned = view(driven.finished)
        await settleTurn(session_id, turned.request_id, turned)
        log('turn', { session_id, request_id: turned.request_id, status: turned.status })
      }
      if (driven.waiting || driven.busy) await sleep(100)
    }
  })
}

async function turnView(session_id, request_id) {
  const entry = await open(session_id)
  const turned = view(await entry.runtime.turn(SCOPE, request_id))
  if (turned && done(turned.status)) await settleTurn(session_id, request_id, turned)
  return turned
}

// --- http ------------------------------------------------------------------------------
const send = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}
async function json(req) {
  let size = 0
  const chunks = []
  for await (const chunk of req) {
    size += chunk.length
    if (size > 1_000_000) throw Object.assign(new Error('body too large'), { status: 413 })
    chunks.push(chunk)
  }
  try {
    return chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {}
  } catch {
    throw Object.assign(new Error('invalid JSON'), { status: 400 })
  }
}

async function route(req, res) {
  const url = new URL(req.url, 'http://x')
  const path = url.pathname.replace(/\/+$/, '') || '/'
  if (req.method === 'GET' && path === '/') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
    res.end(PAGE)
    return
  }
  if (req.method === 'GET' && path === '/healthz') {
    await app`SELECT 1`
    return send(res, 200, { ok: true, live_sessions: live.size, provider: PROVIDER, model: MODEL, auth: CLAUDE_SUBSCRIPTION ? 'oauth' : 'api_key' })
  }
  if (TOKEN && req.headers.authorization !== `Bearer ${TOKEN}`) return send(res, 401, { error: 'unauthorized' })

  if (req.method === 'GET' && path === '/v1/info') {
    return send(res, 200, { provider: PROVIDER, model: MODEL, auth: CLAUDE_SUBSCRIPTION ? 'oauth' : 'api_key' })
  }
  if (req.method === 'GET' && path === '/v1/sessions') {
    const rows = await app`
      SELECT s.session_id, s.config, s.created_at,
        (SELECT count(*)::int FROM app.turns t WHERE t.session_id = s.session_id) AS turn_count,
        (SELECT t.prompt FROM app.turns t WHERE t.session_id = s.session_id ORDER BY t.created_at ASC LIMIT 1) AS title
      FROM app.sessions s
      ORDER BY s.created_at DESC`
    return send(res, 200, { sessions: rows })
  }
  if (req.method === 'POST' && path === '/v1/sessions') {
    const body = await json(req)
    const session_id = Contracts.sessionUuid()
    const config = {
      ...(typeof body.model === 'string' ? { model: body.model } : {}),
      ...(typeof body.instructions === 'string' ? { instructions: body.instructions } : {}),
    }
    await app`INSERT INTO app.sessions (session_id, config) VALUES (${session_id}, ${app.json(config)})`
    await open(session_id)
    return send(res, 201, { session_id })
  }
  const match = path.match(/^\/v1\/sessions\/([\w-]+)(?:\/turns(?:\/([\w.:-]+))?)?$/)
  if (!match) return send(res, 404, { error: 'not found' })
  const [, session_id, request_id] = match
  const isTurns = path.includes('/turns')
  const entry = await open(session_id)
  if (!entry) return send(res, 404, { error: 'unknown session' })

  if (req.method === 'POST' && isTurns && !request_id) {
    const body = await json(req)
    if (typeof body.prompt !== 'string' || !body.prompt || body.prompt.length > MAX_PROMPT)
      return send(res, 400, { error: `prompt must be a string of 1..${MAX_PROMPT} characters` })
    const id = typeof body.request_id === 'string' && /^[\w.:-]{1,100}$/.test(body.request_id) ? body.request_id : randomUUID()
    const submitted = await entry.runtime.submit(SCOPE, { request_id: id, prompt: body.prompt, metadata: {} })
    if (submitted.submitted === 'conflict') return send(res, 409, { error: 'request_id used with a different prompt' })
    if (submitted.submitted === 'too_large') return send(res, 413, { error: 'prompt too large' })
    await app`INSERT INTO app.turns (session_id, request_id, prompt) VALUES (${session_id}, ${id}, ${body.prompt}) ON CONFLICT DO NOTHING`
    await drive(session_id, Date.now() + DRIVE_MS)
    const turn = await turnView(session_id, id)
    return send(res, turn && !done(turn.status) ? 202 : 200, turn)
  }
  if (req.method === 'GET' && isTurns && request_id) {
    await drive(session_id, Date.now() + DRIVE_MS)
    const turn = await turnView(session_id, request_id)
    return turn ? send(res, done(turn.status) ? 200 : 202, turn) : send(res, 404, { error: 'unknown turn' })
  }
  if (req.method === 'GET' && !isTurns) {
    const [row] = await app`SELECT config, created_at FROM app.sessions WHERE session_id = ${session_id}`
    const turns = await app`SELECT request_id, status, prompt, final_message, created_at FROM app.turns WHERE session_id = ${session_id} ORDER BY created_at`
    return send(res, 200, { session_id, ...row, turns })
  }
  return send(res, 405, { error: 'method not allowed' })
}

const server = http.createServer((req, res) => {
  route(req, res).catch((error) => {
    log('error', { message: String(error?.message ?? error), path: req.url })
    if (!res.headersSent) send(res, error?.status ?? 500, { error: error?.status ? error.message : 'internal error' })
    else res.end()
  })
})
server.requestTimeout = 0
server.headersTimeout = 30_000
server.listen(PORT, '0.0.0.0', () => log('listening', { port: PORT, schema: SCHEMA, provider: PROVIDER, model: MODEL, auth: CLAUDE_SUBSCRIPTION ? 'oauth' : 'api_key' }))

// --- recovery --------------------------------------------------------------------------
// A turn left 'running' by a killed instance is finished here, from its journal. Cloud Run
// gives a process CPU while it serves requests, so this runs at boot and whenever traffic arrives.
let recovering = false
async function recover() {
  if (recovering) return
  recovering = true
  try {
    await recoverOnce()
  } finally {
    recovering = false
  }
}
async function recoverOnce() {
  const rows = await app`SELECT DISTINCT session_id FROM app.turns WHERE status NOT IN ('completed', 'failed', 'cancelled')`
  for (const { session_id } of rows) {
    try {
      await drive(session_id, Date.now() + DRIVE_MS)
    } catch (error) {
      log('recover-failed', { session_id, message: String(error?.message ?? error) })
    }
  }
  if (rows.length) log('recovered', { sessions: rows.length })
}
recover().catch((error) => log('recover-failed', { message: String(error?.message ?? error) }))
setInterval(() => recover().catch(() => {}), Number(env.RECOVER_MS ?? 60_000)).unref()

// --- shutdown --------------------------------------------------------------------------
// Cloud Run sends SIGTERM and allows ~10 s. Nothing to flush: the journal is already in Postgres.
for (const signal of ['SIGTERM', 'SIGINT'])
  process.on(signal, async () => {
    log('shutdown', { signal })
    server.close()
    await Promise.allSettled([...live.values()].map((entry) => entry.runtime.dispose()))
    await Promise.allSettled([journal.close(), app.end({ timeout: 3 })])
    process.exit(0)
  })
