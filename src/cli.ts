#!/usr/bin/env node
import { parseArgs } from 'node:util'
import { createInterface } from 'node:readline/promises'
import { readFileSync } from 'node:fs'
import { stdin, stdout, stderr } from 'node:process'
import { readTextInput, readUserPrompts } from './input.js'
import { modes, toolNames, type PermissionMode, type ToolName } from './permissions.js'
import type { Options, Session, QueryEvent, Approval } from './index.js'

const version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version
const invokedName = process.argv[1]?.split(/[\\/]/).pop()
const cliName = invokedName === 'claude-typescript' ? invokedName : 'claude-ts'

const help = `${cliName} ${version}   ·   coding with Claude in your terminal

Usage:
  ${cliName} [options] [prompt]
  ${cliName} -p "Explain the parser"
  git diff | ${cliName} -p "Review this change"
  ${cliName} --sessions

Conversation
      --review-repo [paths...]    Review tracked JS/TS files and Markdown in the selected paths
      --dry-run                   Preview review files and batches without provider calls
      --review-context <file>     Include a contract or caller in every review batch (repeatable)
      --review-jobs <n>           Concurrent review batches (1 to 8, default 1)
      --review <files...>          Review named files in resumable read-only batches
  -p, --print                     Run once and exit
  -c, --continue                  Continue the latest session in this directory
  -r, --resume <uuid>             Resume a saved session
      --fork-session              Keep the original and continue with a new ID
      --session-id <uuid>         Set the ID for a new session
      --sessions                  List saved conversations
      --no-session-persistence    Keep this conversation in memory
      --model <id>                sonnet, opus, haiku, fable, full ID, or ollama/<model>
      --max-turns <n>             Model calls per prompt (default 20)
      --max-output-tokens <n>     Output budget per model call (default 8192)
      --timeout-ms <n>            Time limit per prompt, including tools and approvals
      --output-format <format>    text, json, or stream-json
      --input-format <format>     text or stream-json (one user record per line)
      --json-schema <json>        Validate a structured object response
      --system-prompt <text>      Replace the built-in instructions
      --append-system-prompt <s>  Add instructions
      --bare                      Skip project instructions
      --cwd <path>                Work in this directory

Permissions
      --permission-mode <mode>    ${modes.join(', ')}
      --tools <list>              Expose comma-separated tools ("" for none)
      --require-tool <name>       Require a successful call before accepting the answer
      --require-read <path>       Require a successful Read of this project file per prompt
      --allowedTools <list>       Preapprove listed tools
      --disallowedTools <list>    Remove listed tools, overriding approvals

Tools   ${toolNames.join(', ')}
Default permissions ask before writes and commands. Print mode declines prompts.
Bash runs with your operating system permissions. Use it only in trusted projects.

  -h, --help                      Show this help
  -v, --version                   Print the installed version

Example:
  ${cliName} -p "Summarize the README"

Set ANTHROPIC_API_KEY or ANTHROPIC_AUTH_TOKEN to connect.`
const string = { type: 'string' } as const
const boolean = { type: 'boolean' } as const
const list = { ...string, multiple: true } as const
function parse() {
  return parseArgs({
    allowPositionals: true,
    options: {
      review: boolean,
      'review-repo': boolean,
      'dry-run': boolean,
      'review-jobs': string,
      'review-context': list,
      print: { ...boolean, short: 'p' },
      version: { ...boolean, short: 'v' },
      help: { ...boolean, short: 'h' },
      continue: { ...boolean, short: 'c' },
      resume: { ...string, short: 'r' },
      sessions: boolean,
      'session-id': string,
      'fork-session': boolean,
      'no-session-persistence': boolean,
      'max-turns': string,
      'max-output-tokens': string,
      'timeout-ms': string,
      'permission-mode': string,
      'output-format': string,
      'input-format': string,
      'json-schema': string,
      'system-prompt': string,
      'append-system-prompt': string,
      bare: boolean,
      model: string,
      cwd: string,
      tools: list,
      'require-tool': string,
      'require-read': string,
      allowedTools: list,
      disallowedTools: list,
      'allowed-tools': list,
      'disallowed-tools': list,
    },
  })
}
function names(...args: (string[] | undefined)[]): ToolName[] | undefined {
  if (args.every((a) => !a)) return
  return args
    .flat()
    .flatMap((value) => value?.split(/[,\s]+/).filter(Boolean) ?? [])
    .map((name) => {
      const tool = toolNames.find((t) => t.toLowerCase() === name.toLowerCase())
      if (!tool) throw new Error(`Unknown tool ${name}. Choose from ${toolNames.join(', ')}.`)
      return tool
    })
}
const clean = (value: string) =>
  value.replace(
    /[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
  )
const message = (error: unknown) => (error instanceof Error ? error.message : String(error))
const json = (record: unknown) => console.log(JSON.stringify(record))
let format = 'text'
let active: AbortController | undefined
const stop = () => active?.abort(new Error('Interrupted'))
function failure(error: unknown, session?: Session) {
  const result = message(error)
  if (
    format === 'text' &&
    error instanceof Error &&
    'code' in error &&
    error.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION'
  ) {
    stderr.write(
      `Error: ${clean(result.split('. To specify a positional argument')[0]!)}\nRun ${cliName} --help for usage.\n`,
    )
  } else if (format === 'text') {
    stderr.write(`Error: ${clean(result)}\n`)
  } else {
    json({
      type: 'result',
      subtype: 'error',
      is_error: true,
      result,
      session_id: session?.sessionId,
      model: session?.model,
    })
  }
  process.exitCode = active?.signal.aborted ? 130 : 1
}

async function sessions(options: Options) {
  const { listSessions } = await import('./index.js')
  const saved = await listSessions(options.cwd, options.storage)
  if (format !== 'text') return json(saved)
  if (!saved.length) console.log('No saved conversations in this directory.')
  for (const item of saved)
    console.log(`${item.sessionId}  ${item.updatedAt.slice(0, 16)}  ${clean(item.title)}`)
}

async function print(session: Session, prompt: string, input: string) {
  process.on('SIGINT', () => {
    if (active) stop()
    else process.exit(130)
  })
  async function send(text: string) {
    active = new AbortController()
    const result = await session.send(text, {
      signal: active.signal,
      onEvent: (event) => {
        if (format === 'stream-json') json(event)
      },
    })
    if (format === 'json') json(result)
    if (format === 'text') {
      if (result.is_error) stderr.write(clean(result.result) + '\n')
      else console.log(stdout.isTTY ? clean(result.result) : result.result)
      if (result.permission_denials.length) stderr.write(`Denied: ${result.permission_denials.join(', ')}\n`)
    }
    if (result.is_error) process.exitCode = 1
    active = undefined
  }
  if (input === 'stream-json') {
    if (prompt) throw new Error('Provide user messages on stdin with --input-format stream-json')
    let count = 0
    for await (const content of readUserPrompts(stdin.setEncoding('utf8'))) {
      await send(content)
      count++
      if (process.exitCode) break
    }
    if (!count) throw new Error('Provide at least one user record')
  } else {
    const piped = stdin.isTTY ? '' : await readTextInput(stdin.setEncoding('utf8'))
    await send([piped, prompt].filter(Boolean).join('\n\n'))
  }
}

async function interactive(options: Options, prompt: string) {
  const { createSession } = await import('./index.js')
  const term = createInterface({ input: stdin, output: stdout, historySize: 250 })
  const color = stdout.isTTY && !process.env.NO_COLOR
  const accent = (text: string) => (color ? `\x1b[38;5;173m${text}\x1b[0m` : text)
  const dim = (text: string) => (color ? `\x1b[2m${text}\x1b[0m` : text)
  const lifetime = new AbortController()
  term.on('close', () => {
    lifetime.abort()
    stop()
  })
  term.on('SIGINT', () => {
    if (active) stop()
    else term.close()
  })
  process.on('SIGINT', () => (active ? stop() : term.close()))
  let writing = false
  const newline = () => {
    if (writing) stdout.write('\n')
    writing = false
  }
  const approve = async (request: Approval, signal: AbortSignal) => {
    newline()
    const preview = request.tool === 'Bash' ? request.command : request.diff
    console.log(clean(preview))
    const question = request.tool === 'Bash' ? 'Run this command on your machine?' : 'Apply this change?'
    const answer = await term.question(accent(`${question} [y/N] `), { signal })
    return /^(y|yes)$/i.test(answer.trim())
  }
  const onEvent = (event: QueryEvent) => {
    if (event.type === 'text') {
      stdout.write(clean(event.text))
      writing = true
    }
    if (event.type === 'tool_use') {
      newline()
      const data = event.input as Record<string, unknown> | null
      const label = String(data?.file_path ?? data?.pattern ?? data?.command ?? '').slice(0, 140)
      console.log(dim(`  ↳ ${clean(event.name)}  ${clean(label)}`))
    }
    if (event.type === 'tool_result' && event.is_error) console.log(clean(event.content.slice(0, 1000)))
  }
  try {
    let session = await createSession({ ...options, approve })
    const status = () =>
      console.log(
        dim(
          `${clean(session.model)} · ${options.permissionMode ?? 'default'} · ${clean(session.cwd)}\n${session.sessionId}`,
        ),
      )
    console.log(accent('Claude TypeScript') + '  ' + dim(`v${version}  /help for commands`))
    status()
    while (!lifetime.signal.aborted) {
      try {
        let line = prompt || (await term.question(accent('\n❯ '), { signal: lifetime.signal }))
        prompt = ''
        while (line.endsWith('\\'))
          line = line.slice(0, -1) + '\n' + (await term.question('  ', { signal: lifetime.signal }))
        line = line.trim()
        if (!line) continue
        if (line.startsWith('/')) {
          const [command, arg] = line.split(/\s+/)
          if (['/exit', '/quit', '/bye'].includes(command!)) break
          if (command === '/help')
            console.log(
              '/status   /sessions   /resume <uuid>   /context   /compact   /clear   /exit\nEnd a line with \\ to continue it. Ctrl+C cancels a turn.',
            )
          else if (command === '/status') status()
          else if (command === '/sessions') await sessions(options)
          else if (command === '/context' || command === '/compact') {
            const info = command === '/compact' ? session.compact() : session.contextInfo()
            console.log(`${info.messages} messages · ${info.bytes} bytes of conversation context`)
          } else if (command === '/clear' || command === '/resume') {
            session = await createSession({
              ...options,
              sessionId: undefined,
              forkSession: false,
              resume: command === '/resume' ? arg || true : undefined,
              approve,
            })
            status()
          } else console.log('Unknown command. Use /help.')
          continue
        }
        active = new AbortController()
        const result = await session.send(line, { signal: active.signal, onEvent })
        newline()
        if (result.is_error) console.log(clean(result.result.split('\n').at(-1)!))
        if (result.truncated) {
          console.log(
            'Output limit reached. This turn was discarded. For a resumable review, exit and run ' +
              cliName +
              ' --review <files...>.',
          )
        }
        console.log(
          dim(
            `${result.num_turns} calls · ${result.usage.input_tokens} in · ${result.usage.output_tokens} out`,
          ),
        )
      } catch (error) {
        newline()
        if (!lifetime.signal.aborted)
          stderr.write((active?.signal.aborted ? 'Interrupted' : clean(message(error))) + '\n')
      } finally {
        active = undefined
      }
    }
  } finally {
    term.close()
  }
}

async function main() {
  let parsed
  try {
    parsed = parse()
  } catch (error) {
    // A strict parse can fail before the output format is available.
    const { values } = parseArgs({ strict: false, options: { 'output-format': string } })
    const requested = values['output-format']
    if (requested === 'json' || requested === 'stream-json') format = requested
    throw error
  }
  const { values: v, positionals } = parsed
  if (v.help) return console.log(help)
  if (v.version) return console.log(version)
  format = v['output-format'] ?? 'text'
  if (!['text', 'json', 'stream-json'].includes(format)) {
    format = 'text'
    throw new Error('Invalid output format')
  }
  const input = v['input-format'] ?? 'text'
  if (input !== 'text' && input !== 'stream-json') throw new Error('Invalid input format')
  if (input === 'stream-json' && format !== 'stream-json')
    throw new Error('Use --output-format stream-json with streaming input')
  if (v.continue && v.resume !== undefined) throw new Error('Choose either --continue or --resume')
  if (v.resume === '') throw new Error('Provide a session ID')
  const mode = v['permission-mode'] as PermissionMode | undefined
  if (mode !== undefined && !modes.includes(mode))
    throw new Error(`Choose a permission mode from ${modes.join(', ')}`)
  const required = v['require-tool']
  if (required !== undefined && !toolNames.includes(required as ToolName))
    throw new Error('Choose a single tool name for --require-tool')
  const options: Options = {
    requireTool: required as ToolName | undefined,
    requireRead: v['require-read'],
    cwd: v.cwd,
    model: v.model,
    permissionMode: mode,
    persist: !v['no-session-persistence'],
    sessionId: v['session-id'],
    resume: v.continue ? true : v.resume,
    forkSession: v['fork-session'],
    maxTurns: v['max-turns'] === undefined ? undefined : Number(v['max-turns']),
    maxOutputTokens: v['max-output-tokens'] === undefined ? undefined : Number(v['max-output-tokens']),
    timeoutMs: v['timeout-ms'] === undefined ? undefined : Number(v['timeout-ms']),
    jsonSchema: v['json-schema'] === undefined ? undefined : JSON.parse(v['json-schema']),
    systemPrompt: v['system-prompt'],
    appendSystemPrompt: v['append-system-prompt'],
    bare: v.bare,
    tools: names(v.tools),
    allowedTools: names(v.allowedTools, v['allowed-tools']),
    disallowedTools: names(v.disallowedTools, v['disallowed-tools']),
  }
  if (v.review && v['review-repo']) throw new Error('Choose one review mode')
  if (
    !v.review &&
    !v['review-repo'] &&
    (v['dry-run'] || v['review-context'] || v['review-jobs'] !== undefined)
  )
    throw new Error('Choose --review or --review-repo')
  if (v.review || v['review-repo']) {
    const allowed = new Set([
      'review',
      'review-repo',
      'dry-run',
      'review-jobs',
      'review-context',
      'model',
      'cwd',
      'max-output-tokens',
      'timeout-ms',
      'append-system-prompt',
      'max-turns',
    ])
    for (const flag of Object.keys(v)) {
      if (!allowed.has(flag)) {
        throw new Error('Unsupported with --review: --' + flag)
      }
    }
    const { reviewFiles } = await import('./review.js')
    active = new AbortController()
    process.on('SIGINT', stop)
    return reviewFiles(
      positionals,
      options,
      active.signal,
      (line) => console.error(clean(line)),
      (text) => console.log(clean(text)),
      {
        context: v['review-context'] ?? [],
        repo: !!v['review-repo'],
        dry: !!v['dry-run'],
        jobs: Number(v['review-jobs'] ?? 1),
      },
    )
  }
  if (v.sessions) return sessions(options)
  const prompt = positionals.join(' ')
  if (v.print || !stdin.isTTY || format !== 'text') {
    const { createSession } = await import('./index.js')
    const session = await createSession(options)
    return print(session, prompt, input).catch((error) => failure(error, session))
  }
  await interactive(options, prompt)
}
stdout.on('error', (e: NodeJS.ErrnoException) => {
  if (e.code === 'EPIPE') process.exit(0)
  throw e
})
main().catch(failure)
