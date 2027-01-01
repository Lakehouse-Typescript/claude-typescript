import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { chmod, link, mkdir, readFile, readdir, stat, symlink, unlink, writeFile } from 'node:fs/promises'
import { Workspace, replaceText } from '../dist/workspace.js'
import { runCommand } from '../dist/command.js'
import { fixture } from './helpers.mjs'

test('search respects nested ignores, text filtering, relative globs and case flags', async (t) => {
  const { cwd } = await fixture(t)
  const workspace = await Workspace.open(cwd)
  await mkdir(join(cwd, 'lib'))
  for (const [path, content] of Object.entries({
    '.gitignore': '*.tmp\n',
    'lib/.gitignore': 'ignored.ts\n',
    'lib/ignored.ts': 'hello',
    'lib/show.ts': 'one\nHello\n',
    'test.tmp': 'hello',
    binary: '\0hello',
    '.env': 'hello',
  }))
    await writeFile(join(cwd, path), content)
  assert.equal(await workspace.search({ glob: '**/*.ts' }), 'lib/show.ts')
  assert.equal(await workspace.search({ pattern: '^hel+o$', ignoreCase: true }), 'lib/show.ts:2:Hello')
  assert.equal(await workspace.search({ pattern: 'h.llo', path: 'lib' }), 'No matches')
  assert.equal(await workspace.read('lib/show.ts', 2, 1), '2\tHello')
  await assert.rejects(workspace.read('binary'), /Binary/)
})

test('search uses the same inherited ignores and local exceptions from any starting directory', async (t) => {
  const { cwd } = await fixture(t)
  const workspace = await Workspace.open(cwd)
  await mkdir(join(cwd, 'lib/src'), { recursive: true })
  await mkdir(join(cwd, 'lib/dist'))
  for (const [path, text] of Object.entries({
    '.gitignore': '*.log\n/lib/src/ignored.ts\n',
    'lib/.gitignore': '!keep.log\n',
    'lib/src/keep.log': 'hit',
    'lib/src/skip.log': 'hit',
    'lib/src/ignored.ts': 'hit',
    'lib/src/main.ts': 'hit',
    'lib/dist/output.js': 'hit',
  }))
    await writeFile(join(cwd, path), text)
  for (const path of ['.', 'lib', 'lib/src']) {
    assert.equal(await workspace.search({ path, glob: '**/*' }), 'lib/src/keep.log\nlib/src/main.ts')
    assert.equal(
      await workspace.search({ path, pattern: '^hit$' }),
      'lib/src/keep.log:1:hit\nlib/src/main.ts:1:hit',
    )
  }
  for (const path of ['lib/dist', 'lib/dist/output.js', 'lib/src/ignored.ts']) {
    assert.equal(await workspace.search({ path, pattern: 'hit' }), 'No matches')
  }
  assert.equal(await workspace.read('lib/src/ignored.ts'), '1\thit')
  await writeFile(join(cwd, 'lib/src/.gitignore'), 'keep.log\n')
  assert.equal(await workspace.search({ path: 'lib/src', glob: '*.log' }), 'No matches')
})

test('Grep includes a match deep in a long Unicode line and preserves empty lines and line numbers', async (t) => {
  const { cwd } = await fixture(t)
  const workspace = await Workspace.open(cwd)
  await writeFile(join(cwd, 'log'), 'abc\r\n\r\n' + '🌿'.repeat(1001) + 'needle' + '🌿'.repeat(1001))
  const result = await workspace.search({ pattern: 'needle' })
  assert.match(result, /^log:3:…🌿+needle🌿+…$/u)
  assert.ok(result.length < 1020)
  assert.equal(await workspace.search({ pattern: '^$' }), 'log:2:')
  assert.equal(await workspace.search({ pattern: 'absent' }), 'No matches')
  await writeFile(join(cwd, 'log'), '\n'.repeat(9000) + 'last')
  assert.equal(await workspace.search({ pattern: 'last' }), 'log:9001:last')
})

test('re-including a directory keeps inherited file rules and scoped searches agree', async (t) => {
  const { cwd } = await fixture(t)
  const workspace = await Workspace.open(cwd)
  await mkdir(join(cwd, 'lib/generated'), { recursive: true })
  await writeFile(join(cwd, '.gitignore'), 'generated/\nsecret.ts\n')
  await writeFile(join(cwd, 'lib/.gitignore'), '!generated/\n')
  for (const name of ['public.ts', 'secret.ts']) await writeFile(join(cwd, 'lib/generated', name), 'hit')
  for (const path of ['.', 'lib', 'lib/generated']) {
    assert.equal(await workspace.search({ path, glob: '**/*.ts' }), 'lib/generated/public.ts')
    assert.equal(await workspace.search({ path, pattern: 'hit' }), 'lib/generated/public.ts:1:hit')
  }
  if (process.platform === 'linux') {
    await writeFile(join(cwd, 'lib/generated/SECRET.ts'), 'also visible')
    assert.match(await workspace.search({ glob: '**/*.ts' }), /generated\/SECRET\.ts/)
  }
})

test('a full read can span overlapping pages in any order, for one version of a file', async (t) => {
  const { cwd } = await fixture(t)
  const workspace = await Workspace.open(cwd)
  const path = join(cwd, 'notes')
  await writeFile(path, 'one\ntwo\nthree\nfour\n')
  const overwrite = () =>
    workspace.change(
      'notes',
      () => 'replaced',
      async () => {},
      undefined,
      true,
    )
  assert.equal(await workspace.read('notes', 3, 2), '3\tthree\n4\tfour')
  await workspace.read('notes', 1, 1)
  await assert.rejects(overwrite(), /partially/)
  await writeFile(path, 'one\ntwo\nthree\nupdated\n')
  await workspace.read('notes', 1, 3)
  await assert.rejects(overwrite(), /partially/)
  await workspace.read('notes', 2, 3)
  await overwrite()
  assert.equal(await readFile(path, 'utf8'), 'replaced')
  await writeFile(path, 'one\ntwo\nthree')
  await workspace.read('notes', 3)
  await workspace.read('notes', 1, 2)
  await overwrite()
})

test('large Read pages point at the first omitted line and never count clipped text as read', async (t) => {
  const { cwd } = await fixture(t)
  const workspace = await Workspace.open(cwd)
  const path = join(cwd, 'long')
  const overwrite = () =>
    workspace.change(
      'long',
      () => 'replaced',
      async () => {},
      undefined,
      true,
    )
  await writeFile(path, 'a'.repeat(30000) + '\n' + 'b'.repeat(30000) + '\nlast')
  const first = await workspace.read('long')
  assert.match(first, /\[more lines from 2\]$/)
  assert.doesNotMatch(first, /bbbb/)
  await assert.rejects(overwrite(), /partially/)
  await workspace.read('long', 2)
  await overwrite()
  await writeFile(path, 'x'.repeat(60000) + '\nlast')
  const clipped = await workspace.read('long')
  assert.ok(clipped.length <= 48000)
  assert.match(clipped, /truncated/)
  assert.match(clipped, /more lines from 2/)
  assert.equal(await workspace.read('long', 2), '2\tlast')
  await assert.rejects(overwrite(), /partially/)
})

test('rejects traversal, protected files, symlinks and hard links', async (t) => {
  const { cwd, root } = await fixture(t)
  const workspace = await Workspace.open(cwd)
  const outside = join(root, 'outside')
  await writeFile(outside, 'original')
  await symlink(root, join(cwd, 'shortcut'))
  await link(outside, join(cwd, 'same'))
  for (const name of [
    '../outside',
    outside,
    'shortcut/outside',
    'same',
    '.git/config',
    '.env.local',
    'test.key',
  ]) {
    await assert.rejects(workspace.read(name), /outside|links|link|Protected/)
    await assert.rejects(
      workspace.change(
        name,
        () => '',
        async () => {},
      ),
      /outside|links|link|Protected/,
    )
  }
  assert.equal(await readFile(outside, 'utf8'), 'original')
})

test('exact edits preserve CRLF, dollar signs, Unicode, BOM, and mode', async (t) => {
  const { cwd } = await fixture(t)
  const workspace = await Workspace.open(cwd)
  const path = join(cwd, 'script')
  await writeFile(path, '\uFEFFhello\r\nworld\r\n')
  await chmod(path, 0o751)
  await workspace.read('script')
  await workspace.change(
    'script',
    (s) => replaceText(s, 'hello', '€$&'),
    async () => {},
  )
  assert.equal(await readFile(path, 'utf8'), '\uFEFF€$&\r\nworld\r\n')
  assert.equal((await stat(path)).mode & 0o777, 0o751)
  assert.throws(() => replaceText('abcabc', 'abc', 'a'), /Multiple/)
  assert.throws(() => replaceText('abc', 'ac', 'a'), /not found/)
  assert.equal(replaceText('x x', 'x', '$$', true), '$$ $$')
  assert.throws(() => replaceText('a'.repeat(1000), 'a', 'x'.repeat(10000), true), /2 MiB/)
})

test('partial reads, concurrent changes and canceled approvals preserve user edits', async (t) => {
  const { cwd } = await fixture(t)
  const workspace = await Workspace.open(cwd)
  const path = join(cwd, 'a')
  await writeFile(path, 'one\ntwo')
  const change = (approve, signal) => workspace.change('a', () => 'edited', approve, signal, true)
  await assert.rejects(change(), /Read the latest/)
  await workspace.read('a', 1, 1)
  await assert.rejects(change(), /partially/)
  await workspace.read('a')
  await assert.rejects(
    change(() => writeFile(path, 'different')),
    /changed during approval/,
  )
  await assert.rejects(change(), /Read the latest/)
  await workspace.read('a')
  const controller = new AbortController()
  await assert.rejects(
    change(async () => controller.abort(), controller.signal),
    { name: 'AbortError' },
  )
  assert.equal(await readFile(path, 'utf8'), 'different')
  assert.deepEqual(await readdir(cwd), ['a'])
})

test('Bash reports stderr, nonzero status, output limits, timeout and cancellation', async (t) => {
  const { cwd } = await fixture(t)
  await assert.rejects(runCommand('echo failed >&2; exit 3', cwd, 1000), /Exit 3\nfailed/)
  const output = await runCommand('printf "%050000d" 0', cwd, 1000)
  assert.match(output, /truncated/)
  assert.equal(output.length, 48000)
  await assert.rejects(runCommand('sleep 8', cwd, 50), /Timed out/)
  await assert.rejects(runCommand('sleep 8', cwd, 5000, AbortSignal.timeout(50)), { name: 'TimeoutError' })
})

test('recreating a removed file requires a fresh check for absence', async (t) => {
  const { cwd } = await fixture(t)
  const workspace = await Workspace.open(cwd)
  const file = join(cwd, 'notes.txt')
  await writeFile(file, 'original')
  const target = await workspace.requireRead('notes.txt')
  await workspace.read('notes.txt')
  await unlink(file)
  const recreate = () =>
    workspace.change(
      'notes.txt',
      () => 'replacement',
      async () => {},
      undefined,
      true,
    )
  await assert.rejects(recreate(), /removed after reading/)
  await assert.rejects(workspace.read('notes.txt'), /does not exist/)
  assert.equal(target.satisfied(), false)
  await recreate()
  assert.equal(await readFile(file, 'utf8'), 'replacement')
})
