import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const dir = mkdtempSync(join(tmpdir(), 'claude-ts-consumer-'))
const run = (cmd, args, cwd = dir) => execFileSync(cmd, args, { cwd, encoding: 'utf8', timeout: 90000 })
try {
  const [{ filename, files }] = JSON.parse(
    run('npm', ['pack', '--json', '--silent', '--pack-destination', dir], process.cwd()),
  )
  for (const required of [
    'dist/index.js',
    'dist/index.d.ts',
    'dist/cli.js',
    'README.md',
    'LICENSE',
    'FEATURES.md',
    'examples/review.mjs',
  ]) {
    assert.ok(
      files.some((f) => f.path === required),
      required,
    )
  }
  assert.ok(files.every((f) => !f.path.startsWith('test/') && !f.path.startsWith('src/')))
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ private: true, type: 'module' }))
  run('npm', [
    'install',
    '--ignore-scripts',
    '--no-fund',
    '--no-audit',
    '--prefer-offline',
    join(dir, filename),
  ])
  const manifest = await import(pathToFileURL(resolve('package.json')), { with: { type: 'json' } })
  for (const bin of ['claude-ts', 'claude-typescript']) {
    const executable = join(dir, 'node_modules', '.bin', bin)
    assert.equal(run(executable, ['--version']).trim(), manifest.default.version)
    assert.match(run(executable, ['--help']), /--permission-mode/)
  }
  writeFileSync(
    join(dir, 'check.ts'),
    `import {createSession, type Result, type Options} from 'claude-typescript'
const options:Options={permissionMode:'plan',persist:false}
const session=await createSession(options)
const send=(prompt:string):Promise<Result>=>session.send(prompt)
if(typeof send!=='function'||!session.sessionId) throw Error('Invalid session')
`,
  )
  run(resolve('node_modules/.bin/tsc'), [
    '--strict',
    '--module',
    'nodenext',
    '--target',
    'es2023',
    '--skipLibCheck',
    'check.ts',
  ])
  run(process.execPath, ['check.js'])
  console.log('Clean install, both executables, and TypeScript consumer passed.')
} finally {
  rmSync(dir, { force: true, recursive: true })
}
