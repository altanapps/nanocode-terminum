// Smoke test: needs a Postgres in TEST_DATABASE_URL. Uses a mock model endpoint, no API key.
// It starts the server, runs a turn, SIGKILLs the server, restarts it on the same database and
// checks that the session and the finished turn are still there and the retry is idempotent.
import { spawn } from 'node:child_process'
import { start } from './mock-anthropic.mjs'
const DB = process.env.TEST_DATABASE_URL
if (!DB) throw new Error('set TEST_DATABASE_URL')
const mock = start(54399)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const run = (port) => {
  const child = spawn('node', ['server.mjs'], {
    env: { ...process.env, DATABASE_URL: DB, PORT: String(port), AGENT_TOKEN: 't', ANTHROPIC_API_KEY: 'k', ANTHROPIC_BASE_URL: 'http://127.0.0.1:54399/v1', DRIVE_MS: '20000', DEBUG_REPORT: process.env.DEBUG_REPORT ?? '', NANOCODE_SCHEMA: 'smoke_' + process.pid },
    stdio: ['ignore', 'inherit', 'inherit'],
  })
  return child
}
const call = async (port, method, path, body, token = 't') => {
  const headers = { 'content-type': 'application/json' }
  if (token) headers.authorization = 'Bearer ' + token
  const res = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers, body: body && JSON.stringify(body) })
  const type = res.headers.get('content-type') || ''
  return { status: res.status, type, body: type.includes('json') ? await res.json() : await res.text() }
}
const wait = async (port) => { for (let i = 0; i < 100; i++) { try { if ((await fetch(`http://127.0.0.1:${port}/healthz`)).ok) return } catch {} await sleep(100) } throw new Error('server did not start') }
const assert = (ok, message, extra) => { if (!ok) { console.error('FAIL', message, JSON.stringify(extra)); process.exit(1) } console.log('ok  ', message) }

let a = run(18080); await wait(18080)

const page = await call(18080, 'GET', '/', undefined, '')
assert(page.status === 200 && page.type.includes('text/html'), 'GET / is the chat page without auth', { status: page.status, type: page.type })
assert(
  /localStorage/.test(page.body) && /AGENT_TOKEN|agent-token|agent token/i.test(page.body) && /request_id/.test(page.body) && /\/v1\/sessions/.test(page.body),
  'chat page stores the token, lists sessions and sends a request_id',
)

assert((await fetch('http://127.0.0.1:18080/v1/sessions', { method: 'GET' })).status === 401, 'session list requires auth')
assert((await fetch('http://127.0.0.1:18080/v1/sessions', { method: 'POST' })).status === 401, 'auth required')
const created = await call(18080, 'POST', '/v1/sessions', { instructions: 'Reply with one word.' })
assert(created.status === 201, 'create session', created)
const id = created.body.session_id
const other = await call(18080, 'POST', '/v1/sessions', {})
assert(other.status === 201, 'create second session', other)
const listed = await call(18080, 'GET', '/v1/sessions')
assert(
  listed.status === 200 && listed.body.sessions.some((s) => s.session_id === id) && listed.body.sessions.some((s) => s.session_id === other.body.session_id),
  'GET /v1/sessions lists both sessions',
  listed,
)

const t1 = await call(18080, 'POST', `/v1/sessions/${id}/turns`, { prompt: 'ping', request_id: 'r1' })
assert(t1.status === 200 && t1.body.status === 'completed' && /pong/.test(t1.body.final_message), 'turn completes', t1)
const detail = await call(18080, 'GET', `/v1/sessions/${id}`)
assert(detail.body.turns[0]?.prompt === 'ping' && /pong/.test(detail.body.turns[0]?.final_message || ''), 'session history stores prompt and reply', detail)
const listedAfter = await call(18080, 'GET', '/v1/sessions')
const row = listedAfter.body.sessions.find((s) => s.session_id === id)
assert(row?.title === 'ping' && row.turn_count >= 1, 'session list title is the first prompt', row)

const calls1 = mock.calls()
a.kill('SIGKILL'); await sleep(300)
let b = run(18081); await wait(18081)
const again = await call(18081, 'POST', `/v1/sessions/${id}/turns`, { prompt: 'ping', request_id: 'r1' })
assert(again.status === 200 && again.body.final_message === t1.body.final_message, 'after SIGKILL + restart the same request_id returns the recorded result', again)
assert(mock.calls() === calls1, 'no second model call for the repeated request_id', { calls: mock.calls(), calls1 })
const t2 = await call(18081, 'POST', `/v1/sessions/${id}/turns`, { prompt: 'ping again', request_id: 'r2' })
assert(t2.status === 200 && t2.body.status === 'completed', 'session continues on the new instance', t2)
const info = await call(18081, 'GET', `/v1/sessions/${id}`)
assert(info.body.turns.length === 2, 'turn index in Postgres', info)
const persisted = await call(18081, 'GET', '/v1/sessions')
assert(persisted.body.sessions.some((s) => s.session_id === id && s.turn_count === 2), 'session list survives restart', persisted)
b.kill('SIGTERM'); mock.server.close(); console.log('ALL OK'); process.exit(0)
