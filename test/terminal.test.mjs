import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { fixture, cli, call } from './helpers.mjs'

test(
  'interactive terminal previews changes, asks before Bash, and recovers after Ctrl+C',
  {
    skip: process.platform !== 'linux' || !existsSync('/usr/bin/script'),
    timeout: 15000,
  },
  async (t) => {
    const { env, cwd, requests } = await fixture(t, [
      [call('Write', { file_path: 'a.txt', content: 'hello' })],
      ['Saved.'],
      [call('Bash', { command: 'echo okay' })],
      ['Declined.'],
      [call('Edit', { file_path: 'a.txt', old_string: 'hello', new_string: 'updated' })],
      ['Still available.'],
    ])
    const terminal = spawn('/usr/bin/script', ['-qefc', 'exec "$NODE" "$CLI"', '/dev/null'], {
      cwd,
      env: { ...env, NODE: process.execPath, CLI: cli, NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE },
    })
    t.after(() => {
      if (terminal.exitCode === null) terminal.kill()
    })
    const dialogue = [
      ['❯ ', '/help\n'],
      ['❯ ', 'write\n'],
      ['Apply this change? [y/N] ', 'y\n'],
      ['❯ ', 'command\n'],
      ['Run this command on your machine? [y/N] ', 'n\n'],
      ['❯ ', 'edit\n'],
      ['Apply this change? [y/N] ', '\x03'],
      ['❯ ', 'follow up\n'],
      ['❯ ', '/context\n'],
      ['❯ ', '/compact\n'],
      ['❯ ', '/sessions\n'],
      ['❯ ', '/clear\n'],
      ['❯ ', '/resume\n'],
      ['❯ ', '/exit\n'],
    ]
    let transcript = '',
      pending = ''
    terminal.stdout.setEncoding('utf8').on('data', (chunk) => {
      transcript += chunk
      pending += chunk
      if (dialogue.length && pending.includes(dialogue[0][0])) {
        const [, response] = dialogue.shift()
        pending = ''
        terminal.stdin.write(response)
      }
    })
    const [code] = await once(terminal, 'close')
    assert.equal(code, 0, transcript)
    assert.equal(dialogue.length, 0, transcript)
    assert.match(transcript, /\+hello/)
    assert.match(transcript, /Permission denied for Bash/)
    assert.match(transcript, /Interrupted/)
    assert.match(transcript, /Still available/)
    assert.match(transcript, /bytes of conversation context/)
    assert.equal(await readFile(join(cwd, 'a.txt'), 'utf8'), 'hello')
    assert.equal(requests.length, 6)
  },
)

test('SIGINT interrupts a streaming print request with a structured error', { timeout: 10000 }, async (t) => {
  let started
  const ready = new Promise((resolve) => {
    started = resolve
  })
  const { env, cwd } = await fixture(t, [() => started()])
  const child = spawn(process.execPath, [cli, '-p', 'wait', '--output-format=json'], { cwd, env })
  t.after(() => {
    if (child.exitCode === null) child.kill()
  })
  const closed = once(child, 'close')
  let out = ''
  child.stdout.setEncoding('utf8').on('data', (chunk) => (out += chunk))
  child.stdin.end()
  await ready
  child.kill('SIGINT')
  assert.deepEqual(await closed, [130, null])
  assert.equal(JSON.parse(out).is_error, true)
})

test(
  'an interrupted tool call gets one matching stream result before exit',
  { timeout: 15000 },
  async (t) => {
    const { env, cwd } = await fixture(t, [[call('Bash', { command: 'sleep 30' }, 'waiting')]])
    const child = spawn(
      process.execPath,
      [cli, '-p', '--allowedTools=Bash', '--output-format=stream-json', 'wait'],
      { cwd, env },
    )
    t.after(() => {
      if (child.exitCode === null) child.kill('SIGINT')
    })
    const closed = once(child, 'close')
    let out = ''
    let interrupted = false
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      out += chunk
      if (!interrupted && out.includes('"type":"tool_use"')) {
        interrupted = true
        child.kill('SIGINT')
      }
    })
    child.stdin.end()
    assert.deepEqual(await closed, [130, null])
    const events = out.trim().split('\n').map(JSON.parse)
    assert.deepEqual(
      events.map((event) => event.type),
      ['system', 'tool_use', 'tool_result', 'result'],
    )
    assert.equal(events[2].id, 'waiting')
    assert.equal(events[2].is_error, true)
    assert.equal(events[3].is_error, true)
    assert.equal(events[3].session_id, events[0].session_id)
  },
)
