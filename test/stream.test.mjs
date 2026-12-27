import test from 'node:test'
import assert from 'node:assert/strict'
import { consumeStream } from '../dist/stream.js'

test('an interrupted pending read closes the source and finishes pending tool events', { timeout: 5000 }, async () => {
  const controller = new AbortController()
  const reason = new Error('cancel read')
  let closed = false
  let calls = 0
  const stream = {
    [Symbol.asyncIterator]() { return this },
    async next() {
      if (++calls === 1) return { value: { type: 'tool-call', toolCallId: 'one', toolName: 'lookup' } }
      controller.abort(reason)
      return new Promise(() => {})
    },
    async return() {
      closed = true
      return { done: true }
    },
  }
  const events = []
  await assert.rejects(consumeStream(stream, controller.signal, (event) => events.push(event)), (error) => error === reason)
  assert.equal(closed, true)
  assert.deepEqual(events.map((event) => event.type), ['tool_use', 'tool_result'])
  assert.equal(events[1].is_error, true)
})

test('a cancelled turn leaves the source untouched', async () => {
  const reason = new Error('Stopped')
  async function* events() {
    assert.fail('read from a cancelled turn')
  }
  await assert.rejects(consumeStream(events(), AbortSignal.abort(reason)), (error) => error === reason)
})

test('cancelling from a callback releases the iterator before the next read', async () => {
  const controller = new AbortController()
  const reason = new Error('Stopped')
  let closed = false
  async function* events() {
    try {
      yield { type: 'text-delta', text: 'first' }
      assert.fail('read past cancellation')
    } finally {
      closed = true
    }
  }
  await assert.rejects(
    consumeStream(events(), controller.signal, () => controller.abort(reason)),
    (error) => error === reason,
  )
  assert.equal(closed, true)
})
