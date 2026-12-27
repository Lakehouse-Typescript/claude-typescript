import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createSession, listSessions, query } from '../dist/index.js'
import { SessionStore } from '../dist/sessions.js'
import { fixture } from './helpers.mjs'

async function savedSession(t) {
  const { cwd, storage, options } = await fixture(t, [['reply']])
  const { session_id: id } = await query('hello', options)
  const sessions = join(storage, 'sessions')
  const directory = join(sessions, (await readdir(sessions))[0])
  const path = join(directory, id + '.json')
  return { cwd, storage, options, directory, id, path }
}

test('continue reads each transcript once and compares ISO times with different precision', async (t) => {
  const { cwd, storage } = await fixture(t)
  const store = new SessionStore(cwd, storage)
  const times = ['2026-01-02T12:00:00Z', '2026-01-02T12:00:00.123Z', '2026-01-01T23:59:59.999Z']
  for (const updatedAt of times) {
    await store.save({
      sessionId: randomUUID(),
      root: cwd,
      revision: 1,
      updatedAt,
      title: 'example',
      model: 'local',
      messages: [],
    })
  }
  assert.deepEqual(
    (await store.list()).map((item) => item.updatedAt),
    [times[1], times[0], times[2]],
  )
  const read = t.mock.method(store, 'read')
  assert.equal((await store.load(true)).updatedAt, times[1])
  assert.equal(read.mock.callCount(), times.length)
})

test('listing and continuing skip damaged and unrelated transcripts, explicit resume identifies the bad ID', async (t) => {
  const { cwd, storage, options, directory, id, path } = await savedSession(t)
  const broken = randomUUID()
  const unrelated = randomUUID()
  const transcript = JSON.parse(await readFile(path, 'utf8'))
  await writeFile(join(directory, broken + '.json'), 'private message fragment')
  await writeFile(
    join(directory, unrelated + '.json'),
    JSON.stringify({ ...transcript, sessionId: unrelated, root: '/' }),
  )
  await mkdir(join(directory, randomUUID() + '.json'))
  await writeFile(join(directory, 'other.json'), '{}')
  assert.deepEqual(
    (await listSessions(cwd, storage)).map((s) => s.sessionId),
    [id],
  )
  assert.equal((await createSession({ ...options, resume: true })).sessionId, id)
  await assert.rejects(createSession({ ...options, resume: broken }), {
    message: `Invalid session ${broken}`,
  })
  await assert.rejects(createSession({ ...options, resume: unrelated }), /Invalid session/)
  await assert.rejects(createSession({ ...options, resume: randomUUID() }), /not found/)
})

test('a saved transcript is private and its ID stays reserved for resume', async (t) => {
  const { options, directory, id, path } = await savedSession(t)
  if (process.platform !== 'win32') {
    assert.equal((await stat(directory)).mode & 0o077, 0)
    assert.equal((await stat(path)).mode & 0o077, 0)
  }
  await assert.rejects(createSession({ ...options, sessionId: id }), /already exists/)
  await assert.rejects(createSession({ ...options, resume: id, sessionId: randomUUID() }), /fork-session/)
  const forkId = randomUUID()
  const fork = await createSession({ ...options, resume: id, sessionId: forkId, forkSession: true })
  assert.equal(fork.sessionId, forkId)
  assert.equal(fork.contextInfo().messages, 2)
  assert.deepEqual(await readdir(directory), [id + '.json'])
})
