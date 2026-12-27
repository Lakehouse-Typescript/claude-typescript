import { tool, type ToolSet } from 'ai'
import { z } from 'zod'
import { runCommand } from './command.js'
import { replaceText, type Workspace } from './workspace.js'

export const toolNames = ['Read', 'Glob', 'Grep', 'Write', 'Edit', 'Bash'] as const
export type ToolName = (typeof toolNames)[number]
export const modes = ['default', 'manual', 'plan', 'acceptEdits', 'dontAsk'] as const
export type PermissionMode = (typeof modes)[number]
export type Approval =
  { tool: 'Write' | 'Edit'; path: string; diff: string } | { tool: 'Bash'; command: string }
export type Permissions = {
  permissionMode?: PermissionMode
  tools?: readonly ToolName[]
  allowedTools?: readonly ToolName[]
  disallowedTools?: readonly ToolName[]
  approve?: (request: Approval) => Promise<boolean> | boolean
}

const file_path = z.string().min(1).max(4096)
const path = file_path.optional()
const limit = z.number().int().min(1).max(1000).optional()
const pattern = z.string().min(1).max(512)

export function projectTools(workspace: Workspace, options: Permissions, denials: ToolName[]) {
  const {
    permissionMode: mode = 'default',
    allowedTools = [],
    disallowedTools = [],
    tools = toolNames,
  } = options
  if (!modes.includes(mode)) throw new Error(`Invalid permission mode ${mode}`)
  for (const name of [...tools, ...allowedTools, ...disallowedTools]) {
    if (!toolNames.includes(name)) throw new Error(`Unknown tool ${name}`)
  }
  const approve = async (request: Approval) => {
    if (
      mode !== 'plan' &&
      (allowedTools.includes(request.tool) || (mode === 'acceptEdits' && request.tool !== 'Bash'))
    )
      return
    if (mode !== 'dontAsk' && mode !== 'plan' && (await options.approve?.(request)) === true) return
    denials.push(request.tool)
    throw new Error(`Permission denied for ${request.tool}. Stop and explain the required permission.`)
  }
  // One prompt and one filesystem operation at a time, including batched calls.
  let tail: Promise<unknown> = Promise.resolve()
  const serial = (fn: () => Promise<string>, signal?: AbortSignal) => {
    const current = tail.then(() => {
      signal?.throwIfAborted()
      return fn()
    })
    tail = current.catch(() => {})
    return current
  }

  const available = {
    Read: tool({
      description:
        'Read numbered lines of a UTF-8 project file. Offset is one-based. Read before changing an existing file.',
      inputSchema: z.object({
        file_path,
        offset: z.number().int().positive().optional(),
        limit: z.number().int().min(1).max(5000).optional(),
      }),
      execute: ({ file_path, offset, limit }, { abortSignal }) =>
        serial(() => workspace.read(file_path, offset, limit), abortSignal),
    }),
    Glob: tool({
      description: 'Find project files by glob pattern, e.g. **/*.ts. Path selects a directory.',
      inputSchema: z.object({ pattern, path, limit }),
      execute: ({ pattern, ...rest }, { abortSignal }) =>
        serial(() => workspace.search({ ...rest, glob: pattern }, abortSignal), abortSignal),
    }),
    Grep: tool({
      description:
        'Search project text line-by-line with an RE2 expression. Returns path, line number, and matching text.',
      inputSchema: z.object({ pattern, path, glob: pattern.optional(), '-i': z.boolean().optional(), limit }),
      execute: ({ '-i': ignoreCase, ...args }, { abortSignal }) =>
        serial(() => workspace.search({ ...args, ignoreCase }, abortSignal), abortSignal),
    }),
    Write: tool({
      description: 'Create a UTF-8 file or replace a previously read file. Creates parent directories.',
      inputSchema: z.object({ file_path, content: z.string() }),
      execute: ({ file_path, content }, { abortSignal }) =>
        serial(
          () =>
            workspace.change(
              file_path,
              () => content,
              (path, diff) => approve({ tool: 'Write', path, diff }),
              abortSignal,
              true,
            ),
          abortSignal,
        ),
    }),
    Edit: tool({
      description:
        'Replace an exact, unique string in a file you just read. Set replace_all for repeated occurrences.',
      inputSchema: z.object({
        file_path,
        old_string: z.string().min(1),
        new_string: z.string(),
        replace_all: z.boolean().optional(),
      }),
      execute: ({ file_path, old_string, new_string, replace_all }, { abortSignal }) =>
        serial(
          () =>
            workspace.change(
              file_path,
              (text) => replaceText(text, old_string, new_string, replace_all),
              (path, diff) => approve({ tool: 'Edit', path, diff }),
              abortSignal,
            ),
          abortSignal,
        ),
    }),
    Bash: tool({
      description:
        'Run a noninteractive Bash command in the project. Prefer dedicated file tools. Timeout is in milliseconds.',
      inputSchema: z.object({
        command: z.string().min(1).max(16000),
        timeout: z.number().int().min(1).max(120000).optional(),
      }),
      execute: ({ command, timeout }, { abortSignal }) =>
        serial(async () => {
          await approve({ tool: 'Bash', command })
          return runCommand(command, workspace.root, timeout ?? 30000, abortSignal)
        }, abortSignal),
    }),
  } satisfies ToolSet
  const selected: ToolSet = {}
  for (const name of tools) {
    if (disallowedTools.includes(name)) continue
    if (mode === 'plan' && (name === 'Write' || name === 'Edit' || name === 'Bash')) continue
    selected[name] = available[name]
  }
  return selected
}
