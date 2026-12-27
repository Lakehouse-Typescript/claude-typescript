import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fixture, call } from './helpers.mjs'

test('CLI help, version, validation, and missing credentials work offline', async (t) => {
  const { run, requests } = await fixture(t)
  assert.match((await run(['--help'])).out, /--permission-mode/)
  assert.match((await run(['--version'])).out, /^\d+\.\d+\.\d+/)
  for (const args of [
    ['-p'],
    ['--max-turns', '-1', 'hi'],
    ['--permission-mode', 'custom'],
    ['--tools', 'Bogus'],
    ['--continue', '-r', 'foo'],
    ['--fork-session', 'hi'],
    ['--output-format', 'yaml'],
    ['--resume', '../file'],
    ['--session-id', 'abc', 'hi'],
  ]) {
    const check = await run(args)
    assert.equal(check.code, 1, JSON.stringify(check))
    assert.match(check.err, /Error:/)
  }
  const result = await run(['-p', 'hi', '--output-format=json'], '', { ANTHROPIC_API_KEY: '' })
  assert.equal(result.code, 1)
  assert.match(JSON.parse(result.out).result, /ANTHROPIC_API_KEY/)
  assert.equal(requests.length, 0)
})

test('piped context and flags reach the provider, text stdout stays clean', async (t) => {
  const { run, cwd, requests } = await fixture(t, [['Hello!']])
  await writeFile(join(cwd, 'CLAUDE.md'), 'ignored in bare mode')
  const result = await run(
    [
      '--bare',
      '--model',
      'haiku',
      '--tools',
      '',
      '--system-prompt',
      'Use short sentences.',
      '--append-system-prompt',
      'Include diagrams.',
      '-p',
      'Explain this.',
    ],
    'let a = 42\n',
  )
  assert.deepEqual(result, { code: 0, signal: null, out: 'Hello!\n', err: '' })
  const { body } = requests[0]
  assert.equal(body.model, 'claude-haiku-5-5')
  assert.equal(body.tools?.length ?? 0, 0)
  assert.match(JSON.stringify(body.messages), /let a = 42.*Explain this/)
  assert.match(JSON.stringify(body.system), /Use short sentences.*Include diagrams/)
  assert.doesNotMatch(JSON.stringify(body.system), /ignored in bare mode/)
})

test('JSON output, continuation, fork, and listing retain independent histories', async (t) => {
  const { run, requests } = await fixture(t, [['answer one'], ['answer two'], ['forked']])
  const format = ['-p', '--output-format=json']
  const first = JSON.parse((await run([...format, 'one'])).out)
  const second = JSON.parse((await run([...format, '-c', 'two'])).out)
  assert.equal(first.session_id, second.session_id)
  assert.match(JSON.stringify(requests[1].body.messages), /answer one/)
  const fork = JSON.parse((await run([...format, '-r', first.session_id, '--fork-session', 'three'])).out)
  assert.notEqual(fork.session_id, first.session_id)
  assert.match(JSON.stringify(requests[2].body.messages), /answer two/)
  const list = JSON.parse((await run(['--sessions', '--output-format=json'])).out)
  assert.equal(list.length, 2)
  assert.equal(list[0].sessionId, fork.session_id)
})

test('stream-json emits tool events, deltas and one result per input', async (t) => {
  const { run, requests, cwd } = await fixture(t, [
    [call('Write', { file_path: 'src/new.txt', content: 'hello' })],
    ['Saved file'],
    ['Next answer'],
  ])
  const input = ['write', 'continue']
    .map((content) => JSON.stringify({ type: 'user', message: { role: 'user', content } }))
    .join('\n')
  const result = await run(
    ['--allowedTools', 'Write', '--input-format', 'stream-json', '--output-format', 'stream-json'],
    input,
  )
  assert.equal(result.code, 0, result.err + result.out)
  assert.equal(result.err, '')
  const records = result.out
    .trim()
    .split('\n')
    .map((x) => JSON.parse(x))
  assert.equal(records[0].type, 'system')
  assert.equal(records.filter((r) => r.type === 'tool_use').length, 1)
  assert.equal(records.find((r) => r.type === 'tool_result').is_error, false)
  assert.equal(
    records
      .filter((r) => r.type === 'text')
      .map((r) => r.text)
      .join(''),
    'Saved fileNext answer',
  )
  assert.equal(records.filter((r) => r.type === 'result').length, 2)
  assert.equal(records[0].session_id, records.at(-1).session_id)
  assert.match(JSON.stringify(requests[2].body.messages), /Saved file/)
  assert.equal(await readFile(join(cwd, 'src/new.txt'), 'utf8'), 'hello')
})

test('provider failure returns a single JSON error and exits 1', async (t) => {
  const { run } = await fixture(t)
  const r = await run(['-p', 'hi', '--output-format', 'json'])
  assert.equal(r.code, 1)
  assert.equal(r.err, '')
  const data = JSON.parse(r.out)
  assert.equal(data.is_error, true)
  assert.match(data.result, /Unexpected request/)
  assert.doesNotMatch(r.out, /local-test/)
})

test('print mode exposes tool errors and turn limits', async (t) => {
  const { run } = await fixture(t, [[call('Bash', { command: 'echo hello' })]])
  const result = await run(['--max-turns', '1', '-p', 'greet'])
  assert.equal(result.code, 1)
  assert.equal(result.out, '')
  assert.match(result.err, /limit of 1/)
  assert.match(result.err, /Denied: Bash/)
})

test('malformed streaming input exits with one structured error', async (t) => {
  const { run, requests } = await fixture(t)
  const output = await run(
    ['-p', '--input-format=stream-json', '--output-format=stream-json'],
    '{"type":"user"}\n',
  )
  assert.equal(output.code, 1)
  assert.equal(output.err, '')
  assert.equal(JSON.parse(output.out).is_error, true)
  assert.equal(requests.length, 0)
})

test('argument errors honor the requested JSON format on either side of a bad flag', async (t) => {
  const { run, requests } = await fixture(t)
  for (const args of [
    ['--unknown', '--output-format=json'],
    ['--output-format', 'stream-json', '--max-turns'],
    ['--output-format=json', '--timeout-ms', '0', 'test'],
  ]) {
    const result = await run(args)
    assert.equal(result.code, 1)
    assert.equal(result.err, '')
    assert.equal(JSON.parse(result.out).is_error, true)
  }
  const plain = await run(['--unknown', '--', '--output-format=json'])
  assert.match(plain.err, /Unknown option/)
  assert.equal(requests.length, 0)
})

test('streaming input stops at the first bad record and identifies its line and session', async (t) => {
  const { run, requests } = await fixture(t, [['first answer']])
  const valid = JSON.stringify({ type: 'user', message: { content: 'hello' } })
  const invalid = JSON.stringify({ type: 'user', message: { role: false, content: 'wrong' } })
  const result = await run(
    ['--input-format=stream-json', '--output-format=stream-json'],
    [valid, '', invalid, valid].join('\r\n'),
  )
  assert.equal(result.code, 1)
  const events = result.out.trim().split('\n').map(JSON.parse)
  const results = events.filter((event) => event.type === 'result')
  assert.equal(results.length, 2)
  assert.equal(results[0].is_error, false)
  assert.equal(results[1].is_error, true)
  assert.equal(results[1].session_id, results[0].session_id)
  assert.match(results[1].result, /line 3/)
  assert.equal(requests.length, 1)
})

test('a print deadline ends a stalled turn with one identifiable error and no saved conversation', async (t) => {
  const { run, requests } = await fixture(t, [() => {}])
  const result = await run(['-p', '--timeout-ms=2000', '--output-format=stream-json', 'wait'])
  assert.equal(result.code, 1)
  assert.equal(result.err, '')
  const events = result.out.trim().split('\n').map(JSON.parse)
  assert.deepEqual(
    events.map((event) => event.type),
    ['system', 'result'],
  )
  assert.equal(events[1].session_id, events[0].session_id)
  assert.equal(events[1].model, events[0].model)
  assert.match(events[1].result, /timed out after 2000 ms/)
  assert.equal(requests.length, 1)
  assert.deepEqual(JSON.parse((await run(['--sessions', '--output-format=json'])).out), [])
})

test('the review example runs in the selected project and exposes only read tools', async (t) => {
  const { env, cwd, requests } = await fixture(t, [['Found the entry point.']])
  const { execFile } = await import('node:child_process')
  const { promisify } = await import('node:util')
  const { fileURLToPath } = await import('node:url')
  const example = fileURLToPath(new URL('../examples/review.mjs', import.meta.url))
  const { stdout } = await promisify(execFile)(process.execPath, [example], { cwd, env })
  assert.equal(stdout.trim(), 'Found the entry point.')
  assert.deepEqual(
    requests[0].body.tools.map((t) => t.name),
    ['Read', 'Glob', 'Grep'],
  )
})

test('a required file read in print mode fails closed when the provider guesses', async (t) => {
  const { run, requests } = await fixture(t, [
    ['guess'],
    [call('Read', { file_path: 'file.txt' })],
    ['recorded'],
  ])
  const args = ['-p', '--tools', 'Read', '--require-tool', 'Read', '--output-format', 'json', 'Read file.txt']
  const bad = await run(args)
  assert.equal(bad.code, 1)
  assert.equal(JSON.parse(bad.out).is_error, true)
  const instructions = JSON.stringify(requests[0].body.system)
  assert.match(instructions, /Use Read first/)
  const denied = await run(args)
  assert.equal(denied.code, 1)
  assert.match(JSON.parse(denied.out).result, /did not complete successfully/)
})

test('--require-read distinguishes the requested file from a successful unrelated read', async (t) => {
  const { cwd, run } = await fixture(t, [
    [call('Read', { file_path: 'other' })],
    ['guessed'],
    [call('Read', { file_path: 'requested' })],
    ['verified'],
  ])
  for (const file of ['other', 'requested']) await writeFile(join(cwd, file), 'content')
  const args = ['-p', '--tools=Read', '--require-read=requested', '--output-format=json', 'check']
  const wrong = await run(args)
  assert.equal(wrong.code, 1)
  assert.match(JSON.parse(wrong.out).result, /requested/)
  const correct = await run(args)
  assert.equal(correct.code, 0)
  assert.equal(JSON.parse(correct.out).result, 'verified')
})

test('Opus receives only the required tool first and rejects guesses without an SDK warning', async (t) => {
  const { run, requests, cwd } = await fixture(t, [
    [call('Read', { file_path: 'sample.txt' })],
    ['verified'],
    ['guess'],
  ])
  await writeFile(join(cwd, 'sample.txt'), 'verified')
  const args = [
    '-p',
    '--model',
    'opus',
    '--require-tool',
    'Read',
    '--output-format',
    'json',
    'Read sample.txt',
  ]
  const ok = await run(args)
  assert.equal(ok.code, 0, ok.out)
  assert.equal(ok.err, '')
  assert.deepEqual(
    requests[0].body.tools.map((tool) => tool.name),
    ['Read'],
  )
  assert.equal(requests[0].body.tool_choice.type, 'auto')
  assert.ok(requests[1].body.tools.some((tool) => tool.name === 'Grep'))
  const guess = await run(args)
  assert.equal(guess.code, 1)
  assert.equal(guess.err, '')
  assert.match(JSON.parse(guess.out).result, /Required tool Read/)
})
