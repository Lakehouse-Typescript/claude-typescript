import { constants } from 'node:fs'
import { setImmediate } from 'node:timers/promises'
import { lstat, mkdir, open, readdir, realpath, rename, rm, link } from 'node:fs/promises'
import { randomUUID, createHash } from 'node:crypto'
import { dirname, resolve, relative, sep, isAbsolute, join } from 'node:path'
import { Minimatch } from 'minimatch'
import { createPatch } from 'diff'
import ignore, { type Ignore } from 'ignore'
import { RE2JS } from 're2js'
import { clip, maxOutput } from './output.js'

const maxBytes = 2 * 1024 * 1024
const privateNames =
  /^(?:\.git|\.ssh|\.gnupg|\.aws|\.env(?:\..*)?|\.npmrc|\.netrc|\.claude(?:code)?-typescript|.*\.(?:pem|key|p12))$/i
const hiddenDirs = new Set(['node_modules', 'coverage', 'dist', '.next', '.cache', '.venv', 'target'])
const digest = (s: string) => createHash('sha256').update(s).digest('hex')

export function isMissing(error: unknown) {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT'
}

async function existing(path: string) {
  try {
    return await lstat(path)
  } catch (e) {
    if (!isMissing(e)) throw e
    return undefined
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
    if (!current.isFile() || current.nlink !== 1 || current.ino !== info.ino || current.dev !== info.dev)
      throw new Error('File changed during read')
    if (current.size > maxBytes) throw new Error('File exceeds 2 MiB')
    const data = await handle.readFile()
    if (data.length > maxBytes) throw new Error('File exceeds 2 MiB')
    if (data.includes(0)) throw new Error('Binary file')
    return {
      text: new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(data),
      mode: current.mode & 0o777,
    }
  } finally {
    await handle.close()
  }
}

type Range = [start: number, end: number]
type ReadState = { hash: string; unread: Range[] }

function readPage(text: string, offset: number, limit: number) {
  let start = 0
  for (let line = 1; line < offset && start < text.length; line++) {
    const newline = text.indexOf('\n', start)
    start = newline === -1 ? text.length : newline + 1
  }
  let end = start
  let page = ''
  let more = ''
  for (let line = offset; end < text.length && line < offset + limit; line++) {
    const newline = text.indexOf('\n', end)
    const next = newline === -1 ? text.length : newline + 1
    const row = `${page ? '\n' : ''}${line}\t${text.slice(end, newline === -1 ? next : newline)}`
    const hint = next < text.length ? `\n[more lines from ${line + 1}]` : ''
    if (page.length + row.length + hint.length > maxOutput) {
      if (!page) return { start, end, output: clip(row + hint, '\n[line truncated]' + hint) }
      break
    }
    page += row
    more = hint
    end = next
  }
  return { start, end, output: page + more || '[end of file]' }
}

// Track only ranges still missing from this version, including gaps between pages.
function markRead(unread: Range[], start: number, end: number) {
  if (start === end) return unread
  const remaining: Range[] = []
  for (const [from, to] of unread) {
    if (from < start) remaining.push([from, Math.min(start, to)])
    if (to > end) remaining.push([Math.max(end, from), to])
  }
  return remaining
}

type IgnoreRule = { base: string; filter: Ignore }
const gitIgnore = () => ignore({ ignoreCase: process.platform === 'win32' || process.platform === 'darwin' })

async function rulesFor(directory: string, inherited: IgnoreRule[]) {
  const local = await readText(join(directory, '.gitignore')).catch(() => undefined)
  // A closer rule can reopen a directory. Let older filters check its children individually.
  const rules = inherited.map((rule) => {
    const path = relative(rule.base, directory).split(sep).join('/') + '/'
    if (!rule.filter.ignores(path)) return rule
    const literal = path.replace(/[\\*?[\]]/g, '\\$&')
    return { base: rule.base, filter: gitIgnore().add(rule.filter).add(`!/${literal}`) }
  })
  if (local) rules.unshift({ base: directory, filter: gitIgnore().add(local.text) })
  return rules
}

function excluded(path: string, isDirectory: boolean, rules: IgnoreRule[]) {
  for (const rule of rules) {
    const result = rule.filter.test(relative(rule.base, path) + (isDirectory ? '/' : ''))
    if (result.ignored || result.unignored) return result.ignored
  }
  return false
}

function matchingText(pattern: RE2JS, line: string) {
  const width = 1000
  if (line.length <= width) return pattern.test(line) ? line : undefined
  const match = pattern.matcher(line)
  if (!match.find()) return
  const padding = Math.max(0, Math.floor((width - (match.end() - match.start())) / 2))
  const start = Math.min(line.length - width, Math.max(0, match.start() - padding))
  const snippet = line.slice(start, start + width).replace(/^[\udc00-\udfff]|[\ud800-\udbff]$/g, '')
  return (start ? '…' : '') + snippet + (start + width < line.length ? '…' : '')
}

export interface Search {
  path?: string
  glob?: string
  pattern?: string
  ignoreCase?: boolean
  limit?: number
}

export class Workspace {
  private readonly readThisTurn = new Set<string>()
  private constructor(
    readonly root: string,
    private seen = new Map<string, ReadState>(),
  ) {}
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

  async snapshot(name: string) {
    const { path, rel } = await this.resolvePath(name)
    const file = await readText(path)
    if (!file) {
      throw new Error('Missing review file: ' + rel)
    }
    return { name: rel, text: file.text }
  }

  forgetReads() {
    this.seen.clear()
    this.readThisTurn.clear()
  }

  forTurn() {
    return new Workspace(this.root, new Map(this.seen))
  }

  async requireRead(name: string) {
    if (!name.trim() || name.length > 4096) throw new Error('Provide a project file path for --require-read')
    const { path, rel } = await this.resolvePath(name)
    const info = await existing(path)
    if (!info?.isFile() || info.nlink !== 1 || info.size > maxBytes)
      throw new Error(`Expected a regular project file up to 2 MiB for --require-read: ${rel || '.'}`)
    return { rel, satisfied: () => this.readThisTurn.has(path) }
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
    if (!file) {
      this.seen.delete(path)
      this.readThisTurn.delete(path)
      throw new Error('File does not exist')
    }
    const { start, end, output } = readPage(file.text, offset, limit)
    const hash = digest(file.text)
    const previous = this.seen.get(path)
    const unread: Range[] =
      previous?.hash === hash ? previous.unread : file.text ? [[0, file.text.length]] : []
    this.seen.set(path, { hash, unread: markRead(unread, start, end) })
    if (start < file.text.length || offset === 1) this.readThisTurn.add(path)
    return output
  }

  async search({ path: base = '.', glob, pattern, ignoreCase, limit = 200 }: Search, signal?: AbortSignal) {
    const start = await this.resolvePath(base)
    const files = glob ? new Minimatch(glob, { matchBase: true, nonegate: true, nocomment: true }) : undefined
    const matcher =
      pattern === undefined ? undefined : RE2JS.compile(pattern, ignoreCase ? RE2JS.CASE_INSENSITIVE : 0)
    const output: string[] = []
    let scanned = 0,
      bytes = 0
    const visit = async (path: string, rules: IgnoreRule[]): Promise<boolean> => {
      signal?.throwIfAborted()
      const info = await existing(path)
      if (!info) {
        if (path === start.path) throw new Error('Search path does not exist')
        return false
      }
      if (info.isDirectory()) {
        rules = await rulesFor(path, rules)
        const children = await readdir(path, { withFileTypes: true })
        for (const entry of children.sort((a, b) => a.name.localeCompare(b.name))) {
          if (++scanned > 50000) return true
          if (entry.isSymbolicLink() || privateNames.test(entry.name) || /[\0-\x1f\x7f]/.test(entry.name))
            continue
          if (entry.isDirectory() && hiddenDirs.has(entry.name)) continue
          const child = join(path, entry.name)
          if (excluded(child, entry.isDirectory(), rules)) continue
          if (await visit(child, rules)) return true
        }
      } else if (info.isFile() && info.nlink === 1 && info.size <= maxBytes) {
        const rel = relative(this.root, path)
        if (files && !files.match(relative(start.path, path) || rel)) return false
        if (!matcher) output.push(rel)
        else {
          if (bytes + info.size > 64 * 1024 * 1024) return true
          const file = await readText(path).catch(() => undefined)
          if (!file) return false
          bytes += info.size
          let from = 0
          for (let number = 1; from < file.text.length; number++) {
            if (number % 8192 === 0) await setImmediate(undefined, { signal })
            const newline = file.text.indexOf('\n', from)
            const end = newline === -1 ? file.text.length : newline
            const line = file.text.slice(from, end).replace(/\r$/, '')
            const snippet = matchingText(matcher, line)
            if (snippet !== undefined) output.push(`${rel}:${number}:${snippet}`)
            if (output.length >= limit) return true
            from = end + 1
          }
        }
      }
      return output.length >= limit
    }
    let rules: IgnoreRule[] = []
    let parent = this.root
    for (const part of start.rel.split(sep).filter(Boolean)) {
      signal?.throwIfAborted()
      rules = await rulesFor(parent, rules)
      parent = join(parent, part)
      const directory = (await existing(parent))?.isDirectory() ?? false
      if ((directory && hiddenDirs.has(part)) || excluded(parent, directory, rules)) return 'No matches'
    }
    if (await visit(start.path, rules)) output.push('[search limit reached]')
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
    if (before && overwrite && this.seen.get(path)?.unread.length)
      throw new Error('Finish reading the file or use Edit for a partially read file')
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
        unread: before && after && this.seen.get(path)?.unread.length ? [[0, after.length]] : [],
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
