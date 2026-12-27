import { createHash, randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { lstat, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { modelMessageSchema, type ModelMessage } from 'ai'
import { z } from 'zod'
import { isMissing } from './workspace.js'

const schema = z.object({
  sessionId: z.uuid(),
  root: z.string(),
  revision: z.number().int().positive(),
  updatedAt: z.iso.datetime(),
  model: z.string(),
  title: z.string(),
  messages: z.array(modelMessageSchema),
})
export interface SessionInfo {
  sessionId: string
  title: string
  updatedAt: string
  model: string
}
export interface Transcript extends SessionInfo {
  root: string
  revision: number
  messages: ModelMessage[]
}

class InvalidSession extends Error {
  constructor(id: string) {
    super(`Invalid session ${id}`)
  }
}

export class SessionStore {
  private readonly directory: string
  constructor(
    private root: string,
    storage = process.env.CLAUDE_TS_HOME || join(homedir(), '.claude-typescript'),
  ) {
    this.directory = resolve(storage, 'sessions', createHash('sha256').update(root).digest('hex'))
  }
  private path(id: string) {
    if (!z.uuid().safeParse(id).success) throw new Error('Expected a UUID for the session ID')
    return join(this.directory, id + '.json')
  }
  async read(id: string) {
    const path = this.path(id)
    const info = await lstat(path)
    if (!info.isFile() || info.nlink !== 1) throw new InvalidSession(id)
    const text = await readFile(path, 'utf8')
    let data: unknown
    try {
      data = JSON.parse(text)
    } catch {
      throw new InvalidSession(id)
    }
    const parsed = schema.safeParse(data)
    if (!parsed.success || parsed.data.root !== this.root || parsed.data.sessionId !== id)
      throw new InvalidSession(id)
    return parsed.data
  }
  async list(): Promise<SessionInfo[]> {
    const list: SessionInfo[] = []
    let files: string[]
    try {
      files = await readdir(this.directory)
    } catch (e) {
      if (isMissing(e)) return []
      throw e
    }
    for (const file of files) {
      if (!file.endsWith('.json') || !z.uuid().safeParse(file.slice(0, -5)).success) continue
      try {
        const { sessionId, title, updatedAt, model } = await this.read(file.slice(0, -5))
        list.push({ sessionId, title, updatedAt, model })
      } catch (e) {
        if (!isMissing(e) && !(e instanceof InvalidSession)) throw e
      }
    }
    return list.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  }
  async load(id: string | true) {
    const selected = id === true ? (await this.list())[0]?.sessionId : id
    if (!selected) throw new Error('No saved sessions in this directory')
    try {
      return await this.read(selected)
    } catch (e) {
      if (isMissing(e)) throw new Error(`Session ${selected} was not found in this directory`)
      throw e
    }
  }

  async save(data: Transcript, signal?: AbortSignal) {
    const file = this.path(data.sessionId)
    await mkdir(this.directory, { recursive: true, mode: 0o700 })
    const lock = file + '.lock'
    try {
      await mkdir(lock, { mode: 0o700 })
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw new Error(`Session busy. Check ${lock}`)
      throw e
    }
    const temp = file + '.' + randomUUID()
    try {
      const previous = await this.read(data.sessionId).catch((e) => {
        if (!isMissing(e)) throw e
      })
      if ((previous?.revision ?? 0) !== data.revision - 1)
        throw new Error('Session changed. Resume it again or use --fork-session.')
      await writeFile(temp, JSON.stringify(data), { flag: 'wx', mode: 0o600, signal })
      signal?.throwIfAborted()
      await rename(temp, file)
    } finally {
      await Promise.all([rm(temp, { force: true }), rm(lock, { recursive: true, force: true })])
    }
  }
}
