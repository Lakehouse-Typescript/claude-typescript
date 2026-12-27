import test from 'node:test'
import assert from 'node:assert/strict'
import { consumeStream } from '../dist/stream.js'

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
