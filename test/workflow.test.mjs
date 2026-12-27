import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile, writeFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { createSession, query, listSessions } from '../dist/index.js'
import { fixture, call, respond, localReply } from './helpers.mjs'

test('find, read, edit, verify, and resume a project through the Messages API', async (t) => {
  const { cwd, options, requests, storage } = await fixture(t, [
    [call('Glob', { pattern: '**/*.js' }, 'g'), call('Grep', { pattern: 'hello' }, 's')],
    [call('Read', { file_path: 'hello.js' }, 'r')],
    [call('Edit', { file_path: 'hello.js', old_string: 'hello', new_string: 'world' }, 'e')],
    [call('Bash', { command: 'node hello.js' }, 'b')],
    ['Changed the greeting.'],
    ['world'],
  ])
  await writeFile(join(cwd, 'hello.js'), "console.log('hello')\n")
  await writeFile(join(cwd, 'CLAUDE.md'), 'Keep changes small.')
  const events = [],
    approvals = []
  const result = await query('Update the greeting', {
    ...options,
    approve: (item) => {
      approvals.push(item)
      return true
    },
    onEvent: (e) => events.push(e),
  })
  assert.equal(result.result, 'Changed the greeting.')
  assert.equal(result.num_turns, 5)
  assert.deepEqual(result.usage, { input_tokens: 35, output_tokens: 15 })
  assert.deepEqual(
    approvals.map((x) => x.tool),
    ['Edit', 'Bash'],
  )
  assert.match(approvals[0].diff, /\+console.log\('world'\)/)
  assert.equal(await readFile(join(cwd, 'hello.js'), 'utf8'), "console.log('world')\n")
  assert.equal(requests[0].url, '/v1/messages')
  assert.equal(requests[0].headers['x-api-key'], 'local-test')
  assert.match(JSON.stringify(requests[0].body.system), /Keep changes small/)
  assert.match(JSON.stringify(requests[4].body.messages.at(-1)), /Exit 0.*world/)
  assert.equal(events.at(-1), result)
  assert.equal(events.filter((e) => e.type === 'tool_result' && !e.is_error).length, 5)
  const [info] = await listSessions(cwd, storage)
  assert.equal(info.sessionId, result.session_id)
  const resumed = await createSession({ ...options, resume: true })
  assert.equal((await resumed.send('What prints now?')).result, 'world')
  assert.match(JSON.stringify(requests.at(-1).body.messages), /Changed the greeting/)
})

test('headless default denies writes and reports the denial to the model', async (t) => {
  const { options, cwd, requests } = await fixture(t, [
    [call('Write', { file_path: 'file', content: 'test' })],
    ['Write denied'],
  ])
  const result = await query('write', { ...options, persist: false })
  assert.deepEqual(result.permission_denials, ['Write'])
  assert.match(JSON.stringify(requests[1].body.messages.at(-1)), /Permission denied/)
  await assert.rejects(stat(join(cwd, 'file')), { code: 'ENOENT' })
  assert.deepEqual(await listSessions(cwd, options.storage), [])
})

test('plan mode removes mutating tools even when explicitly allowed', async (t) => {
  const { options, requests } = await fixture(t, [['plan']])
  await query('plan', {
    ...options,
    permissionMode: 'plan',
    allowedTools: ['Bash', 'Edit'],
    disallowedTools: ['Grep'],
  })
  assert.deepEqual(
    requests[0].body.tools.map((t) => t.name),
    ['Read', 'Glob'],
  )
})

test('turn limits and truncated answers surface as errors', async (t) => {
  const { options, requests } = await fixture(t, [
    [call('Glob', { pattern: '*' })],
    (res) => respond(res, ['incomplete'], 'max_tokens'),
  ])
  const result = await query('look', { ...options, maxTurns: 1 })
  assert.equal(result.subtype, 'error_max_turns')
  assert.equal(requests.length, 1)
  const second = await query('next', { ...options, resume: true })
  assert.equal(second.is_error, true)
  assert.equal(second.subtype, 'error_incomplete')
})

test('structured responses validate the actual JSON, including wrong types', async (t) => {
  const { options, requests } = await fixture(t, [['{"count":2}'], ['{"count":"two"}']])
  const settings = {
    ...options,
    model: 'sonnet',
    jsonSchema: {
      type: 'object',
      properties: { count: { type: 'integer' } },
      additionalProperties: false,
      required: ['count'],
    },
  }
  const answer = await query('count them', settings)
  assert.deepEqual(answer.structured_output, { count: 2 })
  assert.equal(requests[0].body.output_config.format.type, 'json_schema')
  await assert.rejects(query('count them', settings), /did not match schema/)
})

test('stale writers cannot clobber a newer saved session', async (t) => {
  const { options, requests } = await fixture(t, [['original'], ['fresh'], ['stale'], ['latest']])
  const first = await query('hello', options)
  const resume = { ...options, resume: first.session_id }
  const older = await createSession(resume)
  await query('one', resume)
  await assert.rejects(older.send('two'), /Session changed/)
  await query('three', resume)
  assert.match(JSON.stringify(requests.at(-1).body.messages), /fresh/)
  assert.doesNotMatch(JSON.stringify(requests.at(-1).body.messages), /stale/)
})

test('canceling a request leaves the session ready for the next turn', async (t) => {
  const controller = new AbortController()
  let ready
  const started = new Promise((resolve) => {
    ready = resolve
  })
  const { options, requests } = await fixture(t, [() => ready(), ['back']])
  const session = await createSession(options)
  const pending = session.send('cancel this', { signal: controller.signal })
  await started
  await assert.rejects(session.send('parallel'), /already running/)
  controller.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  assert.equal((await session.send('restart')).result, 'back')
  assert.doesNotMatch(JSON.stringify(requests[1].body.messages), /cancel this/)
})

test('only committed turns carry read access into the next prompt', async (t) => {
  const read = (file_path) => call('Read', { file_path })
  const write = (file_path, id) => call('Write', { file_path, content: 'changed' }, id)
  const { cwd, options, requests } = await fixture(t, [
    [read('kept')],
    ['Read the first file.'],
    [read('discarded')],
    (res) => respond(res, ['cut short'], 'max_tokens'),
    [write('kept', 'a'), write('discarded', 'b')],
    ['Done.'],
    [write('kept', 'c')],
    ['Read again.'],
  ])
  for (const name of ['kept', 'discarded']) await writeFile(join(cwd, name), 'original')
  const session = await createSession({ ...options, permissionMode: 'acceptEdits' })
  await session.send('Read the first file')
  const before = session.contextInfo()
  assert.equal((await session.send('Read the other file')).is_error, true)
  assert.deepEqual(session.contextInfo(), before)
  await session.send('Update both')
  assert.match(JSON.stringify(requests[5].body.messages.at(-1)), /Read the latest/)
  assert.equal(await readFile(join(cwd, 'kept'), 'utf8'), 'changed')
  assert.equal(await readFile(join(cwd, 'discarded'), 'utf8'), 'original')
  session.compact()
  await session.send('Write once more')
  assert.match(JSON.stringify(requests[7].body.messages.at(-1)), /Read the latest/)
})

test('empty or malformed resume IDs fail before starting a new session', async (t) => {
  const { options, requests } = await fixture(t)
  for (const resume of ['', 'not-a-uuid']) await assert.rejects(createSession({ ...options, resume }), /UUID/)
  assert.equal(requests.length, 0)
})

test(
  'a turn deadline cancels pending approvals and the next prompt can proceed',
  { timeout: 15000 },
  async (t) => {
    const { options, cwd, requests } = await fixture(t, [
      [call('Write', { file_path: 'pending', content: 'first' })],
      ['recovered'],
    ])
    t.mock.timers.enable({ apis: ['setTimeout'] })
    let canceled = false
    const session = await createSession({
      ...options,
      timeoutMs: 10_000,
      approve: (_request, signal) =>
        new Promise((resolve) => {
          signal.addEventListener(
            'abort',
            () => {
              canceled = true
              resolve(true)
            },
            { once: true },
          )
          t.mock.timers.tick(500)
        }),
    })
    await assert.rejects(session.send('time out', { timeoutMs: 500 }), { name: 'TimeoutError' })
    t.mock.timers.reset()
    assert.equal(canceled, true)
    assert.equal(session.contextInfo().messages, 0)
    assert.equal((await session.send('continue')).result, 'recovered')
    assert.doesNotMatch(JSON.stringify(requests[1].body.messages), /time out/)
    await assert.rejects(stat(join(cwd, 'pending')), { code: 'ENOENT' })
    for (const timeoutMs of [0, -1, 0.5, 2 ** 31]) {
      await assert.rejects(createSession({ ...options, timeoutMs }), /timeoutMs/)
      await assert.rejects(session.send('bad deadline', { timeoutMs }), /timeoutMs/)
    }
    assert.equal(requests.length, 2)
  },
)

test('acceptEdits approves file changes and still asks for shell commands', async (t) => {
  const { options, cwd } = await fixture(t, [
    [call('Write', { file_path: 'new', content: 'ok' }, 'a'), call('Bash', { command: 'echo hi' }, 'b')],
    ['done'],
  ])
  const seen = []
  const result = await query('write', {
    ...options,
    permissionMode: 'acceptEdits',
    approve: (r) => {
      seen.push(r.tool)
      return false
    },
  })
  assert.deepEqual(seen, ['Bash'])
  assert.deepEqual(result.permission_denials, ['Bash'])
  assert.equal(await readFile(join(cwd, 'new'), 'utf8'), 'ok')
})

test('compaction trims working context and preserves the full transcript for resume', async (t) => {
  const { options, requests, cwd } = await fixture(t, [
    [call('Read', { file_path: 'notes' })],
    ['Read the notes.'],
    ['Short context.'],
    ['Restored.'],
  ])
  await writeFile(join(cwd, 'notes'), 'detail from tool')
  const session = await createSession(options)
  await session.send('Read notes')
  const before = session.contextInfo()
  assert.ok(session.compact().bytes < before.bytes)
  await session.send('continue')
  const working = JSON.stringify(requests[2].body.messages)
  assert.match(working, /Read the notes/)
  assert.doesNotMatch(working, /detail from tool/)
  await query('resume', { ...options, resume: session.sessionId })
  assert.match(JSON.stringify(requests[3].body.messages), /detail from tool/)
})

test('large contexts retain recent tool pairs while shedding old results', async (t) => {
  const calls = Array.from({ length: 10 }, (_, i) => [call('Read', { file_path: 'notes' }, 'read_' + i)])
  const { options, requests, cwd } = await fixture(t, [...calls, ['done']])
  await writeFile(join(cwd, 'notes'), 'a'.repeat(48000))
  const result = await query('read notes', options)
  assert.equal(result.result, 'done')
  const messages = JSON.stringify(requests.at(-1).body.messages)
  assert.doesNotMatch(messages, /read_0/)
  assert.match(messages, /read_9/)
  assert.equal(messages.match(/"tool_result"/g).length, messages.match(/"tool_use"/g).length)
})

test('custom endpoint with a version suffix and token authentication', async (t) => {
  const { options, requests } = await fixture(t, [['hello']])
  await query('test', {
    ...options,
    authToken: 'test-token',
    apiKey: undefined,
    baseURL: options.baseURL + '/v1/',
  })
  assert.equal(requests[0].url, '/v1/messages')
  assert.equal(requests[0].headers.authorization, 'Bearer test-token')
  assert.equal(requests[0].headers['x-api-key'], undefined)
  await assert.rejects(query('test', { ...options, baseURL: 'http://remote.invalid' }), /HTTPS/)
  await assert.rejects(
    query('test', { ...options, model: 'ollama/example', ollamaHost: 'https://remote.invalid' }),
    /loopback/,
  )
})

test('local model requests use the loopback chat endpoint independently of cloud settings', async (t) => {
  const { options, requests } = await fixture(t, [localReply('local response')])
  const result = await query('hello', { ...options, model: 'ollama/local', ollamaHost: options.baseURL })
  assert.equal(result.result, 'local response')
  assert.equal(requests[0].url, '/v1/chat/completions')
  assert.equal(requests[0].headers.authorization, undefined)
  assert.equal(requests[0].headers['x-api-key'], undefined)
  assert.equal(requests[0].body.model, 'local')
  const schemas = JSON.stringify(requests[0].body.tools)
  assert.doesNotMatch(schemas, /exclusiveMinimum|minimum|maximum/)
  assert.match(schemas, /integer/)
})

test('Ollama streams a required Read, receives the result, and reports usage across calls', async (t) => {
  const { options, requests, cwd } = await fixture(t, [
    localReply(call('Read', { file_path: 'note.txt' }, 'file-call')),
    localReply('indigo'),
  ])
  await writeFile(join(cwd, 'note.txt'), 'The project color is indigo.\n')
  const events = []
  const result = await query('What is the color?', {
    ...options,
    model: 'ollama/local',
    ollamaHost: options.baseURL,
    tools: ['Read'],
    requireRead: 'note.txt',
    onEvent: (event) => events.push(event),
  })
  assert.equal(result.result, 'indigo')
  assert.equal(result.is_error, false)
  assert.deepEqual(result.usage, { input_tokens: 16, output_tokens: 8 })
  assert.deepEqual(requests[0].body.tool_choice, { type: 'function', function: { name: 'Read' } })
  assert.equal(requests[0].body.parallel_tool_calls, false)
  const observation = requests[1].body.messages.at(-1)
  assert.equal(observation.role, 'tool')
  assert.equal(observation.tool_call_id, 'file-call')
  assert.match(observation.content, /The project color is indigo/)
  assert.deepEqual(
    events.map((e) => e.type),
    ['system', 'tool_use', 'tool_result', 'text', 'result'],
  )
  assert.equal(events[1].id, events[2].id)
})

test('Ollama validates schema output in text-only mode', async (t) => {
  const { options, requests } = await fixture(t, [
    localReply('{"color":"indigo"}'),
    localReply('{"color":"pink"}'),
  ])
  const settings = {
    ...options,
    model: 'ollama/local',
    ollamaHost: options.baseURL,
    tools: [],
    jsonSchema: {
      type: 'object',
      properties: { color: { enum: ['indigo', 'red'] } },
      required: ['color'],
      additionalProperties: false,
    },
  }
  const answer = await query('color', settings)
  assert.deepEqual(answer.structured_output, { color: 'indigo' })
  assert.equal(requests[0].body.response_format.type, 'json_schema')
  assert.equal(requests[0].body.tools, undefined)
  await assert.rejects(query('color', settings), /did not match schema/)
})

test('a required tool must be available and return a successful result', async (t) => {
  const { options, requests, cwd } = await fixture(t, [
    ['guessed'],
    [call('Read', { file_path: 'absent' })],
    ['guessed again'],
    [call('Read', { file_path: 'notes' })],
    ['verified'],
  ])
  await writeFile(join(cwd, 'notes'), 'verified')
  const settings = { ...options, requireTool: 'Read' }
  await assert.rejects(query('test', { ...settings, tools: [] }), /unavailable/)
  await assert.rejects(query('read', settings), /required tool 'Read'/)
  assert.equal(requests[0].body.tool_choice.name, 'Read')
  const failed = await query('try again', settings)
  assert.equal(failed.is_error, true)
  const good = await query('verify', settings)
  assert.equal(good.result, 'verified')
  assert.equal(good.is_error, false)
})

test('a required tool still follows the normal approval policy', async (t) => {
  const { options, requests } = await fixture(t, [[call('Bash', { command: 'echo ok' })], ['done']])
  const denied = await query('check', { ...options, requireTool: 'Bash' })
  assert.equal(denied.is_error, true)
  assert.deepEqual(denied.permission_denials, ['Bash'])
  assert.match(JSON.stringify(requests.at(-1).body.messages), /Permission denied/)
})

test('a required file must yield content in this turn, with normalized project paths', async (t) => {
  const read = (file_path, offset) => [call('Read', { file_path, offset })]
  const { options, cwd, requests } = await fixture(t, [
    read('./target.txt'),
    ['correct'],
    read('other.txt'),
    ['wrong file'],
    read('target.txt', 100),
    ['past the end'],
    read('target.txt', 2),
    ['second line'],
    read('empty.txt'),
    ['empty'],
  ])
  await writeFile(join(cwd, 'target.txt'), 'one\ntwo')
  await writeFile(join(cwd, 'other.txt'), 'one\ntwo')
  await writeFile(join(cwd, 'empty.txt'), '')
  const session = await createSession({ ...options, requireRead: join(cwd, 'target.txt') })
  assert.equal((await session.send('check')).result, 'correct')
  assert.equal(requests[0].body.tool_choice.name, 'Read')
  assert.match(JSON.stringify(requests[0].body.system), /target\.txt/)
  const previous = session.contextInfo()
  for (const prompt of ['wrong', 'past EOF']) {
    const result = await session.send(prompt)
    assert.equal(result.subtype, 'error_incomplete')
    assert.match(result.result, /target\.txt/)
    assert.deepEqual(session.contextInfo(), previous)
  }
  assert.equal((await session.send('read a page')).result, 'second line')
  assert.equal((await query('check', { ...options, requireRead: 'empty.txt' })).is_error, false)
})

test('required file validation and tool permissions apply before any provider call', async (t) => {
  const { options, cwd, requests } = await fixture(t)
  await writeFile(join(cwd, 'file'), 'data')
  for (const requireRead of ['', '.', '../file', '.env', 'missing']) {
    await assert.rejects(query('check', { ...options, requireRead }), /file|path|project/i)
  }
  const settings = { ...options, requireRead: 'file' }
  await assert.rejects(query('check', { ...settings, disallowedTools: ['Read'] }), /unavailable/)
  await assert.rejects(query('check', { ...settings, requireTool: 'Bash' }), /require-tool/)
  assert.equal(requests.length, 0)
})

test('session cancellation covers setup and future turns', async (t) => {
  const { options, requests } = await fixture(t, [['ok']])
  const scope = new AbortController()
  const reason = new Error('Session ended')
  const session = await createSession({ ...options, signal: scope.signal })
  const turn = new Error('Skip turn')
  await assert.rejects(session.send('skip', { signal: AbortSignal.abort(turn) }), (e) => e === turn)
  assert.equal((await session.send('run')).result, 'ok')
  scope.abort(reason)
  await assert.rejects(session.send('stop'), (e) => e === reason)
  await assert.rejects(createSession({ signal: scope.signal, cwd: '/missing' }), (e) => e === reason)
  assert.equal(requests.length, 1)
})
