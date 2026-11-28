// Minimal model-API stand-ins for tests. Not for production.
import http from 'node:http'

const ev = (name, data) => `event: ${name}\ndata: ${JSON.stringify({ type: name, ...data })}\n\n`

export function start(port, { delayMs = 0 } = {}) {
  let calls = 0
  const requests = []
  const server = http.createServer(async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    requests.push({
      method: req.method,
      url: req.url,
      authorization: req.headers.authorization ?? null,
      apiKey: req.headers['x-api-key'] ?? null,
    })
    calls++
    await new Promise((r) => setTimeout(r, delayMs))
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(ev('message_start', { message: { id: 'msg_' + calls, type: 'message', role: 'assistant', model: 'mock', content: [], stop_reason: null, usage: { input_tokens: 5, output_tokens: 1 } } }))
    res.write(ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }))
    res.write(ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'pong ' + calls } }))
    res.write(ev('content_block_stop', { index: 0 }))
    res.write(ev('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 3 } }))
    res.end(ev('message_stop', {}))
  })
  server.listen(port, '127.0.0.1')
  return { server, calls: () => calls, requests: () => requests }
}

// OpenAI Responses API (SSE) used by nanocode's Codex provider.
export function startResponses(port, { delayMs = 0 } = {}) {
  let calls = 0
  const paths = []
  const server = http.createServer(async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const url = req.url.split('?')[0]
    paths.push(url)
    if (req.method === 'GET' && url.endsWith('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'gpt-6-luna', object: 'model' }] }))
      return
    }
    calls++
    await new Promise((r) => setTimeout(r, delayMs))
    const id = 'resp_' + calls
    const msg = 'msg_' + calls
    const text = 'pong ' + calls
    const events = [
      { type: 'response.created', response: { id, object: 'response', model: 'mock', status: 'in_progress', output: [] } },
      { type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: msg, role: 'assistant', status: 'in_progress', content: [] } },
      { type: 'response.content_part.added', output_index: 0, item_id: msg, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } },
      { type: 'response.output_text.delta', output_index: 0, item_id: msg, content_index: 0, delta: text },
      { type: 'response.output_text.done', output_index: 0, item_id: msg, content_index: 0, text },
      { type: 'response.content_part.done', output_index: 0, item_id: msg, content_index: 0, part: { type: 'output_text', text, annotations: [] } },
      { type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: msg, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] } },
      { type: 'response.completed', response: { id, object: 'response', model: 'mock', status: 'completed', output: [{ type: 'message', id: msg, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text }] }], usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 } } },
    ]
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(events.map((event) => ev(event.type, event)).join(''))
  })
  server.listen(port, '127.0.0.1')
  return { server, calls: () => calls, paths: () => paths }
}
