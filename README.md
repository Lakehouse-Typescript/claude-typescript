# Claude TypeScript — Terminal workflows and library

An independent terminal coding assistant and TypeScript library for Node.js 22.15+. Search a project, review a proposed patch, run a command, and return to the conversation later. Use Claude through the Anthropic Messages API or a local model through Ollama.

Node.js 22.15+ · [Quick start](#quick-start) · [Permissions](#permissions) · [TypeScript](#typescript) · [Features](FEATURES.md) · [Review script](examples/review.mjs) · [Development](#development) · [License](#license)

## Quick start

Build from this checkout. The help and version commands run locally, so
you can check the installation before choosing a model.

```sh
npm ci
npm run build
node dist/cli.js --help
node dist/cli.js --version
```

Set `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN` in your environment. Start in a project you trust. The current directory supplies the project root. Use `--cwd` to select another directory.

```sh
node dist/cli.js --permission-mode plan "How does a prompt reach the model?"
node dist/cli.js -c "Add a test for the error path"
```

### Run with Ollama

For a local model, start Ollama on loopback with a model you have installed. A short text-only prompt works well for a first check.

```sh
node dist/cli.js --model ollama/qwen2.5:0.5b --bare --tools "" -p "What is 12 plus 30?"
```

Use `--require-read` to accept an answer only after the model reads a specific project file during this prompt. The stream shows the path in `tool_use` and the numbered lines in `tool_result`. Use `--require-tool Read` when any successful read will do.

```sh
node dist/cli.js -p --tools Read --require-read package.json \
  --output-format stream-json "What version does this package declare?"
```

For a reusable command, run `npm pack` here, then install the resulting tarball in a project with `npm install /path/to/claude-typescript-0.1.0.tgz`. The package supplies `claude-ts` and `claude-typescript`. The system `claude` command stays separate.

## Permissions

**Review each command before approving it.** Bash runs with your user account's filesystem and network access. The project path checks apply to the dedicated file tools. A separate worktree or OS sandbox gives you additional isolation.

| Mode | File reads and search | Edits | Bash |
| --- | --- | --- | --- |
| `default` or `manual` | Allow | Ask | Ask |
| `plan` | Allow | Hidden | Hidden |
| `acceptEdits` | Allow | Allow | Ask |
| `dontAsk` | Allow | Explicit approval list | Explicit approval list |

The terminal shows a unified diff or full command. Type `y` to approve once. Enter declines. In print mode, requests that need a prompt are declined and reported in `permission_denials`. `--allowedTools` preapproves entire tools. `--disallowedTools` takes precedence. Plan mode always exposes only read tools.

```sh
npx claude-ts -p --tools Read,Glob,Grep "Locate the CLI parser"
npx claude-ts -p --allowedTools Edit --disallowedTools Bash "Fix the README typo"
git diff | npx claude-ts -p --bare --tools "" "Summarize this diff"
```

The selected provider receives your prompts, project instructions, and requested tool results. Use `--bare` to skip project instruction files. Use `--no-session-persistence` for an in-memory conversation. Saved transcripts include prompts, model replies, and tool results. They live under `~/.claude-typescript/sessions` by default. Set `CLAUDE_TS_HOME` to choose another private location.

## Terminal and scripts

Use `/status`, `/context`, `/compact`, `/sessions`, `/resume <uuid>`, `/clear`, `/help`, and `/exit`. End a line with a backslash for multi-line input. Ctrl+C cancels the current turn. Approved changes already applied stay on disk.

Use `/context` to see the conversation size. `/compact` keeps the conversation text and drops prior tool exchanges from the working context. Resume the saved session to restore those exchanges.

Set `--timeout-ms` to give each prompt a time budget across model calls, tools, and approvals. For example, `--timeout-ms 60000` allows one minute per prompt. Scripts can check the exit code and the final `result` record.

```sh
npx claude-ts --sessions
npx claude-ts -c --fork-session -p "Explore a different fix"
npx claude-ts -p --timeout-ms 60000 --output-format json --permission-mode plan "Summarize the tests"
npx claude-ts -p --output-format stream-json "Find the package entry point"
```

Use `--sessions` to list conversations for this directory, newest first.
Use `-c` to continue the most recent one or `--resume <uuid>` to select a
specific conversation. Add `--fork-session` to keep the original history
and save the new replies separately.

For a live display, process `stream-json` one line at a time. A single input
can produce several text deltas and tool events. Use the final `result`
event as the completed reply so each input contributes one answer.

Use `--json-schema` for a validated object in `structured_output`.

```sh
npx claude-ts -p --output-format json --permission-mode plan \
  --json-schema '{"type":"object","properties":{"entry":{"type":"string"}},"required":["entry"],"additionalProperties":false}' \
  "Find the package entry point"
```

## TypeScript

```ts
import { createSession } from 'claude-typescript'

const session = await createSession({
  permissionMode: 'plan',
  maxTurns: 8,
  timeoutMs: 60_000,
  persist: false,
})

const answer = await session.send('Where is input validated?', {
  onEvent(event) {
    if (event.type === 'tool_use') console.error(event.name)
  },
})
if (answer.is_error) throw new Error(answer.result)
console.log(answer.result)
console.log((await session.send('Which tests cover it?')).result)
```

Use `query(prompt, options)` for a single request and `listSessions(cwd)` for saved conversations. Set `requireRead: 'package.json'` for a file-specific check. Each `send` accepts a `timeoutMs` override and a caller's `AbortSignal` as `signal`. A deadline rejects the promise with a `TimeoutError`. The session stays ready for the next prompt.

Supply an `approve(request, signal)` callback for interactive approvals. Pass the signal to your review UI so it can close a pending prompt when the turn ends.

Pass `{ signal }` to `createSession` to cover setup and every turn. Pass it to
`session.send` to stop just one turn and reuse the session. Cancelling from `onEvent` releases the stream before the next read and preserves the signal's reason.

## Guides

[Permissions](#permissions) · [TypeScript API](#typescript)

## Development

```sh
npm run typecheck
npm test
npm run format:check
npm run test:package
```

The test suite uses temporary projects and local fixtures for Claude and Ollama. The package check installs a fresh tarball, runs both executables, and compiles a strict TypeScript consumer with declaration checking enabled. See [FEATURES.md](FEATURES.md) for the supported surface and limits.

### Stop a streamed turn

Cancellation from a callback releases the iterator before it reads another
event. The local stream tests also cover a turn cancelled before its first
read.

```sh
npm run build
node --test test/stream.test.mjs
```

## License

[Apache License 2.0](LICENSE)
