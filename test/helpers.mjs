import { createServer } from 'node:http'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { once } from 'node:events'

export const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url))
export const call = (name, input, id = 'tool_1') => ({ type: 'tool_use', name, input, id })

export function localReply(reply) {
  return (res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const send = (choices, usage) => {
      const chunk = {
        id: 'chat-local',
        object: 'chat.completion.chunk',
        created: 123,
        model: 'local',
        choices,
        usage,
      }
      res.write(`data: ${JSON.stringify(chunk)}\n\n`)
    }
    const delta = (value, finish_reason = null) => send([{ index: 0, delta: value, finish_reason }])
    if (typeof reply === 'string') {
      delta({ role: 'assistant', content: reply })
      delta({}, 'stop')
    } else {
      const args = JSON.stringify(reply.input)
      delta({
        role: 'assistant',
        tool_calls: [
          {
            index: 0,
            type: 'function',
            id: reply.id,
            function: { name: reply.name, arguments: args.slice(0, 4) },
          },
        ],
      })
      delta({ tool_calls: [{ index: 0, function: { arguments: args.slice(4) } }] })
      delta({}, 'tool_calls')
    }
    send([], { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 })
    res.end('data: [DONE]\n\n')
  }
}

export function respond(res, blocks, stop) {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  const send = (type, data = {}) =>
    res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
  send('message_start', {
    message: {
      id: 'msg_mock',
      model: 'test-model',
      type: 'message',
      role: 'assistant',
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 7, output_tokens: 0 },
    },
  })
  let hasTools = false
  for (const [index, block] of blocks.entries()) {
    const text = typeof block === 'string'
    const content_block = text ? { type: 'text', text: '' } : { ...block, input: {} }
    send('content_block_start', { index, content_block })
    if (!text) hasTools = true
    const value = text ? block : JSON.stringify(block.input)
    for (const chunk of [value.slice(0, 3), value.slice(3)].filter(Boolean)) {
      send('content_block_delta', {
        index,
        delta: text ? { type: 'text_delta', text: chunk } : { type: 'input_json_delta', partial_json: chunk },
      })
    }
    send('content_block_stop', { index })
  }
  send('message_delta', {
    delta: { stop_reason: stop ?? (hasTools ? 'tool_use' : 'end_turn'), stop_sequence: null },
    usage: { output_tokens: 3 },
  })
  send('message_stop')
  res.end()
}

export async function fixture(t, replies = []) {
  const root = await mkdtemp(join(tmpdir(), 'claude-ts-'))
  const cwd = join(root, 'project'),
    storage = join(root, 'state')
  await mkdir(cwd)
  const requests = []
  const server = createServer(async (req, res) => {
    let data = ''
    for await (const chunk of req) data += chunk
    requests.push({ body: JSON.parse(data), headers: req.headers, url: req.url })
    const next = replies.shift()
    if (typeof next === 'function') return next(res)
    if (!next)
      return res.writeHead(400, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          type: 'error',
          error: { type: 'invalid_request_error', message: 'Unexpected request' },
        }),
      )
    respond(res, next)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    server.closeAllConnections()
    server.close()
    await rm(root, { recursive: true, force: true })
  })
  const baseURL = `http://127.0.0.1:${server.address().port}`
  const options = { cwd, storage, baseURL, apiKey: 'local-test', model: 'test-model' }
  const env = {
    PATH: process.env.PATH,
    NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE,
    HOME: root,
    CLAUDE_TS_HOME: storage,
    ANTHROPIC_API_KEY: options.apiKey,
    ANTHROPIC_BASE_URL: baseURL,
    ANTHROPIC_MODEL: options.model,
    NO_COLOR: '1',
  }
  async function run(args, input = '', overrides = {}) {
    const proc = spawn(process.execPath, [cli, ...args], {
      cwd,
      env: { ...env, ...overrides },
      timeout: 10000,
    })
    let out = '',
      err = ''
    proc.stdout.setEncoding('utf8').on('data', (data) => (out += data))
    proc.stderr.setEncoding('utf8').on('data', (data) => (err += data))
    proc.stdin.end(input)
    const [code, signal] = await once(proc, 'close')
    return { code, signal, out, err }
  }
  return { cwd, root, storage, requests, run, options, env }
}
