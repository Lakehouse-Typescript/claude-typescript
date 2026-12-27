import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { readTextInput, readUserPrompts } from '../dist/input.js'

test('stream input preserves Unicode across byte boundaries, CRLF and a final line without a newline', async () => {
  const records = ['café', '多行\n🌿'].map((content) =>
    JSON.stringify({ type: 'user', message: { content } }),
  )
  const bytes = Buffer.from(records.join('\r\n\n'))
  const source = Readable.from(Array.from(bytes, (byte) => Buffer.of(byte))).setEncoding('utf8')
  assert.deepEqual(await Array.fromAsync(readUserPrompts(source)), ['café', '多行\n🌿'])
})

test('stream input validates every record before reading the next one', async () => {
  for (const line of ['null', '{', '{"type":"user","message":{"content":"  "}}']) {
    const source = Readable.from(['\n', line, '\n'])
    await assert.rejects(readUserPrompts(source).next(), /line 2/)
  }
})

test('both input modes enforce the limit before requesting another chunk', async () => {
  async function* oversized() {
    yield 'x'.repeat(2_000_000)
    yield 'x'
    assert.fail('Read beyond input limit')
  }
  await assert.rejects(readTextInput(oversized()), /Standard input exceeds/)
  await assert.rejects(readUserPrompts(oversized()).next(), /line 1 exceeds/)
})
