import { execFileSync } from 'node:child_process'
import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFile, readFile, stat, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { fixture, respond } from './helpers.mjs'

test('review checkpoints, splits truncation, resumes and invalidates on change', async (t) => {
  const { cwd, run, requests } = await fixture(t, [
    (res) => respond(res, ['unfinished'], 'max_tokens'),
    ['finding A'],
    ['finding B'],
    ['new version'],
  ])
  const args = ['--review', 'a.ts', 'b.ts']
  await writeFile(join(cwd, 'a.ts'), 'first line\nnext line')
  await writeFile(join(cwd, 'b.ts'), 'second file')
  const first = await run(['--max-turns', '2', ...args])
  assert.equal(first.code, 1)
  assert.match(first.out, /finding A/)
  assert.match(first.err, /Repeat the command/)
  const next = await run(args)
  assert.equal(next.code, 0, next.err)
  assert.equal(requests.length, 3)
  assert.match(next.out, /finding A[\s\S]*finding B/)
  assert.doesNotMatch(next.out, /unfinished/)
  const report = next.err.match(/Complete: (.+)/)[1]
  assert.equal((await stat(report)).mode & 0o777, 0o600)
  assert.match(await readFile(report, 'utf8'), /finding B/)
  assert.equal(requests[0].body.tools?.length ?? 0, 0)
  assert.equal((await run(args)).out, next.out)
  assert.equal(requests.length, 3)
  await writeFile(join(cwd, 'a.ts'), 'changed')
  assert.match((await run(args)).out, /new version/)
  assert.equal(requests.length, 4)
})

test('reviews preflight every path and reject unrelated flags before sending', async (t) => {
  const { cwd, run, requests } = await fixture(t)
  await writeFile(join(cwd, 'a.ts'), 'safe')
  for (const args of [[], ['a.ts', '.env'], ['../outside'], ['--tools', 'Bash', 'a.ts']]) {
    assert.equal((await run(['--review', ...args])).code, 1)
  }
  assert.equal(requests.length, 0)
})

test('large files keep absolute line numbers across independent review batches', async (t) => {
  const { cwd, run, requests } = await fixture(t, [['one'], ['two']])
  await writeFile(join(cwd, 'large.ts'), ('x'.repeat(999) + '\n').repeat(100) + 'last')
  const r = await run(['--review', 'large.ts'])
  assert.equal(r.code, 0, r.err)
  assert.equal(requests.length, 2)
  const parts = requests.flatMap(({ body }) => JSON.parse(body.messages[0].content[0].text))
  const lines = parts
    .map((p) => p.body)
    .join('')
    .trimEnd()
    .split('\n')
  assert.equal(lines.length, 101)
  assert.equal(lines.at(-1), '101\tlast')
})

test('repository preview selects tracked sources and tests without spending a call', async (t) => {
  const { cwd, run, requests } = await fixture(t, [['ok']])
  const git = (...args) => execFileSync('git', args, { cwd })
  git('init', '-q')
  for (const name of ['core.ts', 'core.test.mjs', 'README.md', 'config.json', '.env.ts', 'local.ts'])
    await writeFile(join(cwd, name), 'original')
  git('add', '--', 'core.ts', 'core.test.mjs', 'README.md', 'config.json', '.env.ts')
  await writeFile(join(cwd, 'core.ts'), 'working tree')
  const preview = await run(['--review-repo', '--dry-run'], '', { ANTHROPIC_API_KEY: '' })
  assert.equal(preview.code, 0, preview.err)
  const scope = JSON.parse(preview.out)
  assert.equal(scope.files, 3)
  assert.deepEqual(scope.batches.flatMap((b) => b.files).sort(), ['README.md', 'core.test.mjs', 'core.ts'])
  assert.equal(requests.length, 0)
  for (const args of [
    ['--dry-run'],
    ['--review-repo', '--review'],
    ['--review-repo', '--review-jobs', '0'],
    ['--review-repo', 'missing'],
  ])
    assert.equal((await run(args)).code, 1)
  assert.equal(requests.length, 0)
  const r = await run(['--review-repo', 'core.ts'])
  assert.equal(r.code, 0, r.err)
  assert.match(requests[0].body.messages[0].content[0].text, /working tree/)
  assert.match(r.err, /1 calls · 0 reused · 7 input/)
  const file = r.err.match(/Complete: (.+)/)[1]
  const report = await readFile(file, 'utf8')
  assert.match(report, /scope.json/)
  assert.deepEqual(JSON.parse(await readFile(join(file, '..', 'scope.json'), 'utf8'))[0].files, ['core.ts'])
})
test('concurrent review respects call budget and orders the resumed report', async (t) => {
  const { cwd, run, requests } = await fixture(t, [['one'], ['two'], ['three']])
  const files = ['one.ts', 'two.ts', 'three.ts']
  for (const name of files) await writeFile(join(cwd, name), name.repeat(10000))
  const args = ['--review', '--review-jobs', '2', '--max-turns', '2', ...files]
  const first = await run(args)
  assert.equal(first.code, 1)
  assert.equal(requests.length, 2)
  const next = await run(args)
  assert.equal(next.code, 0, next.err)
  assert.equal(requests.length, 3)
  const report = await readFile(next.err.match(/Complete: (.+)/)[1], 'utf8')
  assert.match(report, /Batch 1[\s\S]*one.ts[\s\S]*Batch 2[\s\S]*two.ts[\s\S]*Batch 3[\s\S]*three.ts/)
  assert.match(next.err, /1 calls · 2 reused/)
})

test('shared contracts reach every batch and invalidate stale reviews', async (t) => {
  const { cwd, run, requests } = await fixture(t, [['one'], ['two'], ['changed'], ['changed']])
  for (const name of ['a.ts', 'b.ts']) await writeFile(join(cwd, name), 'x'.repeat(50000))
  const contract = join(cwd, 'GUIDE.md')
  await writeFile(contract, 'contract v1')
  const args = ['--review', '--review-context', 'GUIDE.md', 'a.ts', 'b.ts']
  assert.equal((await run(args)).code, 0)
  for (const request of requests) {
    const parts = JSON.parse(request.body.messages[0].content[0].text)
    assert.equal(parts[1].contextOnly, true)
    assert.match(parts[1].body, /contract v1/)
  }
  await writeFile(contract, 'contract v2')
  assert.equal((await run(args)).code, 0)
  assert.equal(requests.length, 4)
  await writeFile(contract, 'x'.repeat(30001))
  assert.equal((await run(args)).code, 1)
  assert.equal(requests.length, 4)
})

test('repository discovery skips local deletions and rejects partial path matches before sending', async (t) => {
  const { cwd, run, requests } = await fixture(t, [['done']])
  execFileSync('git', ['init', '-q'], { cwd })
  for (const name of ['keep.ts', 'gone.ts', 'data.json']) await writeFile(join(cwd, name), '{}')
  execFileSync('git', ['add', '.'], { cwd })
  await unlink(join(cwd, 'gone.ts'))
  const preview = await run(['--review-repo', '--dry-run'])
  assert.equal(preview.code, 0, preview.err)
  const scope = JSON.parse(preview.out)
  assert.deepEqual(scope.skipped, ['gone.ts'])
  assert.deepEqual(scope.batches[0].files, ['keep.ts'])
  for (const path of ['missing', 'data.json']) {
    const bad = await run(['--review-repo', 'keep.ts', path])
    assert.equal(bad.code, 1)
    assert.ok(bad.err.includes(path))
  }
  assert.equal((await run(['--review', 'gone.ts'])).code, 1)
  assert.equal(requests.length, 0)
  const result = await run(['--review-repo', 'keep.ts', 'gone.ts'])
  assert.equal(result.code, 0, result.err)
  assert.match(
    await readFile(result.err.match(/Complete: (.+)/)[1], 'utf8'),
    /Skipped deleted files: gone.ts/,
  )
})

test('an unsplittable response preserves completed work in later batches across runs', async (t) => {
  const { cwd, run, requests } = await fixture(t, [
    (res) => respond(res, ['partial'], 'max_tokens'),
    ['second finding'],
  ])
  for (const name of ['a.ts', 'b.ts']) await writeFile(join(cwd, name), 'x'.repeat(50000))
  for (let i = 0; i < 2; i++) {
    const result = await run(['--review', 'a.ts', 'b.ts'])
    assert.equal(result.code, 1)
    assert.match(result.err, /Failed batches: 1/)
    assert.doesNotMatch(result.err, /Complete:/)
    assert.match(result.out, /second finding/)
    assert.equal(requests.length, 2)
  }
})

test('a failed split still reviews its sibling with full shared context and resumes in order', async (t) => {
  const { cwd, run, requests } = await fixture(t, [
    (res) => respond(res, ['partial'], 'max_tokens'),
    (res) => respond(res, [], 'refusal'),
    ['right'],
    ['left'],
  ])
  await writeFile(join(cwd, 'contract.ts'), 'FIRST\nsecond\nthird\nLAST')
  const args = ['--review', '--review-context', 'contract.ts', 'contract.ts']
  const first = await run(args)
  assert.equal(first.code, 1)
  assert.match(first.err, /Failed batches: 1a/)
  assert.match(first.out, /right/)
  const next = await run(args)
  assert.equal(next.code, 0, next.err)
  assert.equal(requests.length, 4)
  const report = await readFile(next.err.match(/Complete: (.+)/)[1], 'utf8')
  assert.match(report, /left[\s\S]*right/)
  for (const request of requests.slice(1)) {
    const parts = JSON.parse(request.body.messages[0].content[0].text)
    assert.match(parts.find((p) => p.contextOnly).body, /FIRST[\s\S]*LAST/)
  }
})

test('review provider retries share the request budget across concurrent batches', async (t) => {
  const busy = (res) =>
    res
      .writeHead(503, { 'content-type': 'application/json', 'retry-after': '0.01' })
      .end(JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'retry' } }))
  const { cwd, run, requests } = await fixture(t, [busy, ['ok'], ['unexpected']])
  for (const name of ['a.ts', 'b.ts']) await writeFile(join(cwd, name), 'x'.repeat(50000))
  const result = await run(['--review', '--review-jobs', '2', '--max-turns', '2', 'a.ts', 'b.ts'])
  assert.equal(result.code, 1)
  assert.match(result.err, /call limit reached/)
  assert.match(result.err, /This run · 2 calls/)
  assert.equal(requests.length, 2)
  const single = await fixture(t, [busy, ['recovered']])
  await writeFile(join(single.cwd, 'one.ts'), 'one')
  const success = await single.run(['--review', '--max-turns', '2', 'one.ts'])
  assert.equal(success.code, 0, success.err)
  assert.equal(single.requests.length, 2)
  assert.match(success.err, /This run · 2 calls/)
})

test('a batch timeout leaves the next independent batch runnable', async (t) => {
  const { cwd, run, requests } = await fixture(t, [() => {}, ['second finding']])
  for (const name of ['a.ts', 'b.ts']) await writeFile(join(cwd, name), 'x'.repeat(50000))
  const result = await run(['--review', '--timeout-ms', '1500', 'a.ts', 'b.ts'])
  assert.equal(result.code, 1)
  assert.equal(requests.length, 2)
  assert.match(result.err, /Failed batches: 1/)
  assert.match(result.out, /second finding/)
})
