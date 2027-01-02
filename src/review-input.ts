import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { relative, resolve, sep } from 'node:path'
import { Workspace } from './workspace.js'

const limit = 90000

export type Part = { name: string; body: string }

export function parts(name: string, text: string) {
  const result: Part[] = []
  let body = ''
  for (const [i, line] of text.split('\n').entries()) {
    const row = i + 1 + '\t' + line + '\n'
    if (row.length > limit) {
      throw new Error('Review line too large: ' + name + ' line ' + (i + 1))
    }
    if (body.length + row.length > limit) {
      result.push({ name, body })
      body = ''
    }
    body += row
  }
  result.push({ name, body })
  return result
}

export async function tracked(workspace: Workspace, paths: string[]) {
  async function list(flag: string) {
    const { stdout } = await promisify(execFile)(
      'git',
      ['--literal-pathspecs', 'ls-files', '-z', flag, '--', ...paths],
      { cwd: workspace.root, maxBuffer: 16000000 },
    )
    return stdout.split('\0').filter(Boolean)
  }
  const [trackedFiles, deletedFiles] = await Promise.all([list('--cached'), list('--deleted')])
  const deleted = new Set(deletedFiles)
  const names = trackedFiles.filter(
    (name) =>
      /\.(?:[cm]?[jt]sx?|md)$/i.test(name) &&
      !name
        .split('/')
        .some(
          (part) =>
            part.startsWith('.') || ['node_modules', 'dist', 'build', 'coverage', 'vendor'].includes(part),
        ),
  )
  // Keep implementations and matching tests close even across sibling trees.
  const key = (name: string) =>
    name
      .split('/')
      .pop()!
      .replace(/\.(test|spec)\./, '.')
      .replace(/\.[^.]+$/, '')
  const selected = names.filter((name) => !deleted.has(name))
  const skipped = names.filter((name) => deleted.has(name))
  for (const path of paths) {
    const prefix = relative(workspace.root, resolve(workspace.root, path)).split(sep).join('/')
    if (!names.some((name) => !prefix || name === prefix || name.startsWith(prefix + '/'))) {
      throw new Error('No tracked source or Markdown files matched: ' + path)
    }
  }
  return { files: selected.sort((a, b) => key(a).localeCompare(key(b)) || a.localeCompare(b)), skipped }
}

export async function batches(workspace: Workspace, files: string[]) {
  if (!files.length) {
    throw new Error('Pass project files after --review')
  }
  const groups: Part[][] = []
  const seen = new Set<string>()
  let current: Part[] = []
  let length = 0
  for (const file of files) {
    const { name, text } = await workspace.snapshot(file)
    if (seen.has(name)) {
      continue
    }
    seen.add(name)
    for (const part of parts(name, text)) {
      if (length + part.body.length > limit) {
        groups.push(current)
        current = []
        length = 0
      }
      current.push(part)
      length += part.body.length
      if (length + groups.length * limit > 12000000) {
        throw new Error('Select fewer files for one review')
      }
    }
  }
  groups.push(current)
  return groups
}
