import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { chmod, link, mkdir, readFile, readdir, stat, symlink, writeFile } from 'node:fs/promises'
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
  assert.match(await runCommand('printf "%050000d" 0', cwd, 1000), /truncated/)
  await assert.rejects(runCommand('sleep 8', cwd, 50), /Timed out/)
  await assert.rejects(runCommand('sleep 8', cwd, 5000, AbortSignal.timeout(50)), { name: 'TimeoutError' })
})
