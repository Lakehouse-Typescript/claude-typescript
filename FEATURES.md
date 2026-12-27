# Compatibility and limits

This project implements a local subset of the [Claude Code CLI](https://code.claude.com/docs/en/cli-reference). The package has its own terminal UI, transcript format, and event schema. The supported surface is listed below.

## CLI

| Area | Supported behavior |
| --- | --- |
| Input | Interactive prompt, initial prompt, `-p` / `--print`, pipes, `--input-format text\|stream-json` |
| Output | `--output-format text\|json\|stream-json`, `--json-schema` (strict JSON Schema draft 7 object) |
| Session | `-c` / `--continue`, `-r` / `--resume <uuid>`, `--fork-session`, `--session-id`, `--sessions`, `--no-session-persistence` |
| Model | `--model`, `--max-turns` (20), `--max-output-tokens` (8192 per call) |
| Project | `--cwd`, `--bare`, `--system-prompt`, `--append-system-prompt` |
| Permissions | `--permission-mode`, `--tools`, `--require-tool`, `--allowedTools`, `--disallowedTools`, and kebab-case aliases |
| Information | `-v` / `--version`, `-h` / `--help` |

Use a comma-separated or quoted space-separated list of whole tool names. Repeat list options to combine them. The empty string selects zero tools. Explicit tool removals and plan mode override approvals.

`--require-tool Read` (library option `requireTool: 'Read'`) requests a specific first call and requires at least one successful call to that tool during the turn. Permissions still apply. Providers that support forced tool choice can use this option. For reliable automation, inspect the requested path and returned content as well.

The project root supplies `CLAUDE.md`, `.claude/CLAUDE.md`, and `CLAUDE.local.md` in that order. Each prompt refreshes the instructions. `--system-prompt` replaces the default coding guidance. The working directory, permission guidance, project instructions and appended text follow it.

## Provider selection

Provide a full [Claude model ID](https://platform.claude.com/docs/en/models/overview) or use `sonnet` (default), `opus`, `haiku`, or `fable`. The model flag takes priority over a resumed session's model, followed by `ANTHROPIC_MODEL`. `ANTHROPIC_BASE_URL` accepts an HTTPS service root or versioned `/v1` URL, and supports plain HTTP on loopback. The Messages client uses `ANTHROPIC_AUTH_TOKEN` or `ANTHROPIC_API_KEY`.

`ollama/<model>` selects a local chat completions endpoint. `OLLAMA_HOST` defaults to `http://127.0.0.1:11434`. Choose a model with tool calling for project work. When using the sibling Ollama TypeScript server, pair `--json-schema` with `--tools ""` so the server can constrain the response directly. The library also accepts an AI SDK `languageModel` instance.

## Tools

| Tool | Behavior |
| --- | --- |
| Read | Numbered UTF-8 lines, one-based offset, up to 5,000 lines per call |
| Glob | Relative glob patterns and basename matching |
| Grep | RE2 line search, optional file glob and case folding |
| Write | New files with parent directories or full replacement after a complete read |
| Edit | Exact unique text or all matches, literal replacement, preview before approval |
| Bash | Noninteractive Bash in the project, combined output, 30 second default and 120 second maximum timeout |

Dedicated file tools use regular files up to 2 MiB within the project. They skip symbolic and hard links, Git metadata and selected private paths such as `.env`, `.ssh`, and `*.pem`. Review the project for sensitive content before starting. Search walks nested `.gitignore` rules and skips common build directories. Named reads can access ignored source files. Searches return up to 200 hits by default, with a ceiling of 1,000 hits, 50,000 visited entries, or 64 MiB of searched text. Tool text is capped at 48,000 characters.

Edits compare a content fingerprint with the last read, recheck the file after approval, and publish from a temporary file in the same directory. Existing permission bits are preserved. File edits and command approvals are serialized. Bash receives a small environment containing standard path, home, locale, shell, time zone, and user settings. Treat Bash approval as full local command execution.

## Automation

`json` returns one result including `session_id`, `result`, `is_error`, `subtype`, `num_turns`, `usage`, and `permission_denials` on completed turns. Check denials independently of response success. A model may explain a declined operation. The CLI exits 0 for a complete answer, 1 for an error or an incomplete response, and 130 for an interrupted print request.

`stream-json` writes one JSON object per line. Each turn starts with `system`, includes `text` deltas and paired `tool_use` / `tool_result` events by ID, and ends in `result`. Startup and provider failures emit an error result. Streaming input accepts user messages with string content, one per line, in a shared session.

```sh
printf '%s\n' '{"type":"user","message":{"role":"user","content":"List entry points"}}' \
  '{"type":"user","message":{"role":"user","content":"Explain the first one"}}' |
  npx claude-ts -p --permission-mode plan --input-format stream-json --output-format stream-json
```

Once the serialized message history exceeds 384,000 bytes, the provider request keeps recent tool pairs from the last six messages and the conversation text. The saved history retains the original messages. `session.compact()` and `/compact` clear prior tool calls and results from the working context and reset file read tracking.

Completed prompts and turn-limit stops save a transcript by default. A session belongs to its canonical working directory. Parallel sends on one session are rejected. On conflicting saves, the newest stored revision stays intact. Use `--fork-session` to work from a separate copy.
