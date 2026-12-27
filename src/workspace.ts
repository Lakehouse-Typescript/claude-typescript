import { constants } from 'node:fs'
import { lstat, mkdir, open, readdir, realpath, rename, rm, link } from 'node:fs/promises'
import { randomUUID, createHash } from 'node:crypto'
import { dirname, resolve, relative, sep, isAbsolute, join } from 'node:path'
import { Minimatch } from 'minimatch'
import { createPatch } from 'diff'
import ignore, { type Ignore } from 'ignore'
import { RE2JS } from 're2js'

const maxBytes = 2 * 1024 * 1024
const maxOutput = 48_000
const privateNames =
  /^(?:\.git|\.ssh|\.gnupg|\.aws|\.env(?:\..*)?|\.npmrc|\.netrc|\.claude(?:code)?-typescript|.*\.(?:pem|key|p12))$/i
const hiddenDirs = new Set(['node_modules', 'coverage', 'dist', '.next', '.cache', '.venv', 'target'])
const digest = (s: string) => createHash('sha256').update(s).digest('hex')
export const clip = (s: string) => (s.length > maxOutput ? s.slice(0, maxOutput) + '\n[output truncated]' : s)

export function isMissing(error: unknown) {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT'
}

async function existing(path: string) {
  try {
    return await lstat(path)
  } catch (e) {
    if (!isMissing(e)) throw e
  }
}

async function readText(path: string) {
  const info = await existing(path)
  if (!info) return
  if (!info.isFile() || info.nlink !== 1) throw new Error('Expected a regular file with a single link')
  if (info.size > maxBytes) throw new Error('File exceeds 2 MiB')
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const current = await handle.stat()
    if (!current.isFile() || current.ino !== info.ino || current.dev !== info.dev)
      throw new Error('File changed during read')
    const data = await handle.readFile()
    if (data.includes(0)) throw new Error('Binary file')
    return {
      text: new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(data),
      mode: current.mode & 0o777,
    }
  } finally {
    await handle.close()
  }
}

export interface Search {
  path?: string
  glob?: string
  pattern?: string
  ignoreCase?: boolean
  limit?: number
}

export class Workspace {
  private seen = new Map<string, { hash: string; complete: boolean }>()
  private constructor(readonly root: string) {}
  static async open(cwd: string) {
    const root = await realpath(cwd)
    if (!(await lstat(root)).isDirectory()) throw new Error('Expected a project directory')
    return new Workspace(root)
  }

  private async resolvePath(name: string) {
    const path = resolve(this.root, name)
    const rel = relative(this.root, path)
    if (rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel))
      throw new Error('Path outside the project')
    let current = this.root
    for (const part of rel.split(sep)) {
      if (privateNames.test(part) || /[\0-\x1f\x7f]/.test(part)) throw new Error('Protected path')
      current = join(current, part)
      if ((await existing(current))?.isSymbolicLink()) throw new Error('Symbolic links are excluded')
    }
    return { path, rel }
  }

  forgetReads() {
    this.seen.clear()
  }

  async instructions() {
    const blocks: string[] = []
    for (const name of ['CLAUDE.md', '.claude/CLAUDE.md', 'CLAUDE.local.md']) {
      const { path } = await this.resolvePath(name)
      const file = await readText(path)
      if (file?.text) blocks.push(`Project instructions from ${name}\n${clip(file.text)}`)
    }
    return blocks.join('\n\n')
  }

  async read(name: string, offset = 1, limit = 2000) {
    const { path } = await this.resolvePath(name)
    const file = await readText(path)
    if (!file) throw new Error('File does not exist')
    const lines = file.text.split('\n')
    if (lines.at(-1) === '') lines.pop()
    const chunk = lines.slice(offset - 1, offset - 1 + limit).map((line, i) => `${offset + i}\t${line}`)
    if (lines.length >= offset + limit) chunk.push(`[more lines from ${offset + limit}]`)
    const result = chunk.join('\n') || '[end of file]'
    const hash = digest(file.text)
    const previous = this.seen.get(path)
    const complete = offset === 1 && limit >= lines.length && result.length <= maxOutput
    if (complete || previous?.hash !== hash) this.seen.set(path, { hash, complete })
    return clip(result)
  }

  async search({ path: base = '.', glob, pattern, ignoreCase, limit = 200 }: Search, signal?: AbortSignal) {
    const start = await this.resolvePath(base)
    const files = glob ? new Minimatch(glob, { matchBase: true, nonegate: true, nocomment: true }) : undefined
    const matcher =
      pattern === undefined ? undefined : RE2JS.compile(pattern, ignoreCase ? RE2JS.CASE_INSENSITIVE : 0)
    const output: string[] = []
    let scanned = 0,
      bytes = 0
    const visit = async (path: string, rules: { base: string; filter: Ignore }[]): Promise<boolean> => {
      signal?.throwIfAborted()
      if (++scanned > 50000 || bytes > 64 * 1024 * 1024) return true
      const info = await lstat(path)
      if (info.isDirectory()) {
        const local = await readText(join(path, '.gitignore')).catch(() => undefined)
        if (local) rules = [...rules, { base: path, filter: ignore().add(local.text) }]
        const children = await readdir(path, { withFileTypes: true })
        for (const entry of children.sort((a, b) => a.name.localeCompare(b.name))) {
          if (entry.isSymbolicLink() || privateNames.test(entry.name) || /[\0-\x1f\x7f]/.test(entry.name))
            continue
          if (entry.isDirectory() && hiddenDirs.has(entry.name)) continue
          const child = join(path, entry.name)
          if (rules.some((r) => r.filter.ignores(relative(r.base, child) + (entry.isDirectory() ? '/' : ''))))
            continue
          if (await visit(child, rules)) return true
        }
      } else if (info.isFile() && info.nlink === 1) {
        const rel = relative(this.root, path)
        if (files && !files.match(relative(start.path, path) || rel)) return false
        if (!matcher) output.push(rel)
        else {
          const file = await readText(path).catch(() => undefined)
          if (!file) return false
          bytes += info.size
          const lines = file.text.split(/\r?\n/)
          if (lines.at(-1) === '') lines.pop()
          for (const [index, line] of lines.entries()) {
            if (matcher.test(line)) output.push(`${rel}:${index + 1}:${line.slice(0, 1000)}`)
            if (output.length >= limit) return true
          }
        }
      }
      return output.length >= limit
    }
    if (await visit(start.path, [])) output.push('[search limit reached]')
    return clip(output.join('\n') || 'No matches')
  }

  async change(
    name: string,
    transform: (previous: string | undefined) => string,
    approve: (path: string, preview: string) => Promise<void>,
    signal?: AbortSignal,
    overwrite = false,
  ) {
    const { path, rel } = await this.resolvePath(name)
    const before = await readText(path)
    if (before && this.seen.get(path)?.hash !== digest(before.text))
      throw new Error('Read the latest file before editing')
    if (before && overwrite && !this.seen.get(path)?.complete)
      throw new Error('Use Edit for a partially read file')
    if (!before && this.seen.has(path)) throw new Error('File was removed after reading')
    const after = transform(before?.text)
    if (after === before?.text) return 'Already up to date'
    if (Buffer.byteLength(after) > maxBytes || after.includes('\0'))
      throw new Error('Expected up to 2 MiB of text')
    const patch = createPatch(rel, before?.text ?? '', after, undefined, undefined, { timeout: 500 })
    if (patch === undefined) throw new Error('Diff too large. Use a smaller edit.')
    await approve(rel, patch)
    signal?.throwIfAborted()
    await this.resolvePath(name)
    await mkdir(dirname(path), { recursive: true })
    const temp = join(dirname(path), '.edit-' + randomUUID())
    const handle = await open(temp, 'wx', 0o600)
    try {
      try {
        await handle.writeFile(after)
        if (before) await handle.chmod(before.mode)
      } finally {
        await handle.close()
      }
      await this.resolvePath(name)
      const latest = await readText(path)
      if (latest?.text !== before?.text || latest?.mode !== before?.mode)
        throw new Error('File changed during approval. Read it again.')
      signal?.throwIfAborted()
      if (before) await rename(temp, path)
      else await link(temp, path)
      this.seen.set(path, {
        hash: digest(after),
        complete: !before || overwrite || this.seen.get(path)?.complete === true,
      })
    } finally {
      await rm(temp, { force: true })
    }
    return `Saved ${rel} (${Buffer.byteLength(after)} bytes)`
  }
}

export function replaceText(text: string | undefined, oldText: string, newText: string, all = false) {
  if (text === undefined) throw new Error('File does not exist')
  if (!oldText || !text.includes(oldText)) throw new Error('Exact text not found')
  if (!all && text.indexOf(oldText) !== text.lastIndexOf(oldText))
    throw new Error('Multiple matches. Include more context or use replace_all.')
  if (newText.length > oldText.length) {
    let length = text.length
    for (let i = text.indexOf(oldText); i !== -1; i = text.indexOf(oldText, i + oldText.length)) {
      length += newText.length - oldText.length
      if (length > maxBytes) throw new Error('Result exceeds 2 MiB')
    }
  }
  return text.replaceAll(oldText, () => newText)
}
