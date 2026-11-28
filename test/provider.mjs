// Provider switch: missing-key startup, MODEL override, and a Codex turn against a Responses mock.
import { spawn } from 'node:child_process'
import { start, startResponses } from './mock-anthropic.mjs'

const DB = process.env.TEST_DATABASE_URL
if (!DB) throw new Error('set TEST_DATABASE_URL')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const assert = (ok, message, extra) => { if (!ok) { console.error('FAIL', message, JSON.stringify(extra)); process.exit(1) } console.log('ok  ', message) }

const waitExit = (child, ms = 5000) => new Promise((resolve, reject) => {
  const t = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('process did not exit')) }, ms)
  child.on('exit', (code) => { clearTimeout(t); resolve({ code, stderr: child.stderrText, stdout: child.stdoutText }) })
})
const spawnCapture = (env) => {
  const child = spawn('node', ['server.mjs'], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  child.stdoutText = ''
  child.stderrText = ''
  child.stdout.on('data', (d) => { child.stdoutText += d })
  child.stderr.on('data', (d) => { child.stderrText += d })
  return child
}
const clean = (extra) => {
  const env = { ...process.env, ...extra }
  delete env.ANTHROPIC_API_KEY
  delete env.OPENAI_API_KEY
  delete env.CLAUDE_CODE_OAUTH_TOKEN
  delete env.ALLOW_PUBLIC
  Object.assign(env, extra)
  return env
}

{
  const child = spawnCapture(clean({ DATABASE_URL: DB, AGENT_TOKEN: 't', MODEL_PROVIDER: 'openai' }))
  const { code, stderr } = await waitExit(child)
  assert(code === 1 && /OPENAI_API_KEY is required/.test(stderr), 'openai provider refuses to start without OPENAI_API_KEY', { code, stderr })
}
{
  const child = spawnCapture(clean({ DATABASE_URL: DB, AGENT_TOKEN: 't', MODEL_PROVIDER: 'claude', OPENAI_API_KEY: 'k' }))
  const { code, stderr } = await waitExit(child)
  assert(code === 1 && /ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN is required/.test(stderr), 'claude provider ignores OPENAI_API_KEY and still needs an Anthropic key or Claude OAuth token', { code, stderr })
}
{
  const child = spawnCapture(clean({ DATABASE_URL: DB, AGENT_TOKEN: 't', MODEL_PROVIDER: 'grok', ANTHROPIC_API_KEY: 'k' }))
  const { code, stderr } = await waitExit(child)
  assert(code === 1 && /MODEL_PROVIDER must be/.test(stderr), 'unknown MODEL_PROVIDER is rejected', { code, stderr })
}

{
  const child = spawnCapture(clean({ DATABASE_URL: DB, AGENT_TOKEN: 't', MODEL_PROVIDER: 'claude' }))
  const { code, stderr } = await waitExit(child)
  assert(code === 1 && /ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN is required/.test(stderr), 'claude provider refuses to start with neither API key nor OAuth token', { code, stderr })
}

const oauthMock = start(54402)
{
  const env = clean({
    DATABASE_URL: DB,
    PORT: '18086',
    AGENT_TOKEN: 't',
    MODEL_PROVIDER: 'claude',
    CLAUDE_CODE_OAUTH_TOKEN: 'oauth-test-token',
    ANTHROPIC_BASE_URL: 'http://127.0.0.1:54402/v1',
    DRIVE_MS: '20000',
    NANOCODE_SCHEMA: 'oauth_' + process.pid,
  })
  const child = spawnCapture(env)
  const waitPort = async (port) => { for (let i = 0; i < 100; i++) { try { if ((await fetch('http://127.0.0.1:' + port + '/healthz')).ok) return } catch {} await sleep(100) } throw new Error(child.stderrText || 'oauth server did not start') }
  await waitPort(18086)
  const call = async (method, path, body) => {
    const res = await fetch('http://127.0.0.1:18086' + path, { method, headers: { authorization: 'Bearer t', 'content-type': 'application/json' }, body: body && JSON.stringify(body) })
    return { status: res.status, body: await res.json() }
  }
  const info = await call('GET', '/v1/info')
  assert(info.status === 200 && info.body.provider === 'claude' && info.body.auth === 'oauth', 'info reports claude oauth auth when only CLAUDE_CODE_OAUTH_TOKEN is set', info)
  const created = await call('POST', '/v1/sessions', {})
  assert(created.status === 201, 'oauth session created', created)
  const turn = await call('POST', `/v1/sessions/${created.body.session_id}/turns`, { prompt: 'ping', request_id: 's1' })
  assert(turn.status === 200 && turn.body.status === 'completed' && /pong/.test(turn.body.final_message || ''), 'claude subscription turn completes', turn)
  const req = oauthMock.requests().at(-1)
  assert(req?.authorization === 'Bearer oauth-test-token' && !req.apiKey, 'subscription dispatch sends Authorization Bearer and not x-api-key', req)
  assert(/\?beta=true/.test(req?.url || ''), 'subscription endpoint uses /messages?beta=true', req)
  child.kill('SIGTERM')
}

const mock = startResponses(54401)

const env = clean({
  DATABASE_URL: DB,
  PORT: '18085',
  AGENT_TOKEN: 't',
  MODEL_PROVIDER: 'openai',
  OPENAI_API_KEY: 'near-key',
  OPENAI_BASE_URL: 'http://127.0.0.1:54401/v1',
  MODEL: 'z-ai/glm-5.3-flash',
  DRIVE_MS: '20000',
  NANOCODE_SCHEMA: 'prov_' + process.pid,
})
const child = spawnCapture(env)
const wait = async (port) => { for (let i = 0; i < 100; i++) { try { if ((await fetch('http://127.0.0.1:' + port + '/healthz')).ok) return } catch {} await sleep(100) } throw new Error(child.stderrText || 'server did not start') }
await wait(18085)
const call = async (method, path, body) => {
  const res = await fetch('http://127.0.0.1:18085' + path, { method, headers: { authorization: 'Bearer t', 'content-type': 'application/json' }, body: body && JSON.stringify(body) })
  return { status: res.status, body: await res.json() }
}
const info = await call('GET', '/v1/info')
assert(info.status === 200 && info.body.provider === 'openai' && info.body.model === 'z-ai/glm-5.3-flash', 'info reports openai provider and MODEL override', info)
const health = await (await fetch('http://127.0.0.1:18085/healthz')).json()
assert(health.provider === 'openai' && health.model === 'z-ai/glm-5.3-flash', 'healthz reports the same provider', health)

const created = await call('POST', '/v1/sessions', {})
assert(created.status === 201, 'openai session created', created)
const turn = await call('POST', `/v1/sessions/${created.body.session_id}/turns`, { prompt: 'ping', request_id: 'o1' })
assert(turn.status === 200 && turn.body.status === 'completed' && /pong/.test(turn.body.final_message || ''), 'openai/codex turn completes against the Responses mock', turn)
assert(mock.calls() >= 1, 'mock received a Responses request', { calls: mock.calls(), paths: mock.paths() })

child.kill('SIGTERM')
mock.server.close()
console.log('ALL OK')
process.exit(0)
