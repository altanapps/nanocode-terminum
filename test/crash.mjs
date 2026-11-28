// Kill the server in the middle of a model call, restart it, and check recovery finishes the turn.
import { spawn } from 'node:child_process'
import { start } from './mock-anthropic.mjs'
const DB = process.env.TEST_DATABASE_URL
const mock = start(54398, { delayMs: 4000 })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const run = (port) => spawn('node', ['server.mjs'], { env: { ...process.env, DATABASE_URL: DB, PORT: String(port), AGENT_TOKEN: 't', ANTHROPIC_API_KEY: 'k', ANTHROPIC_BASE_URL: 'http://127.0.0.1:54398/v1', DRIVE_MS: '30000', RECOVER_MS: '1000', NANOCODE_SCHEMA: 'crash_' + process.pid }, stdio: ['ignore', 'inherit', 'inherit'] })
const call = async (port, method, path, body) => { const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { authorization: 'Bearer t', 'content-type': 'application/json' }, body: body && JSON.stringify(body) }); return { status: r.status, body: await r.json() } }
const wait = async (port) => { for (let i = 0; i < 100; i++) { try { if ((await fetch(`http://127.0.0.1:${port}/healthz`)).ok) return } catch {} await sleep(100) } throw new Error('no start') }
let a = run(18090); await wait(18090)
const { body: { session_id } } = await call(18090, 'POST', '/v1/sessions', {})
const pending = call(18090, 'POST', `/v1/sessions/${session_id}/turns`, { prompt: 'slow ping', request_id: 'c1' }).catch(() => 'connection died')
await sleep(1500); a.kill('SIGKILL'); console.log('killed mid-turn:', await pending)
let b = run(18091); await wait(18091)
let turn
for (let i = 0; i < 60; i++) { turn = (await call(18091, 'GET', `/v1/sessions/${session_id}/turns/c1`)).body; if (turn.status === 'completed') break; await sleep(500) }
console.log('after restart:', JSON.stringify(turn), 'model calls:', mock.calls())
b.kill('SIGTERM'); mock.server.close(); process.exit(turn.status === 'completed' ? 0 : 1)
