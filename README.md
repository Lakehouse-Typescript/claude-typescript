# Claude TypeScript - Review code and Git diffs from the terminal

Search a codebase, review a patch or pick up a conversation where you left off. The independent CLI and TypeScript library work with Claude through the Anthropic Messages API and with local models through Ollama.

Node.js 22.15+ · [Quick start](#quick-start) · [Install from source](#install-from-source) · [CLI](#command-line) · [Features](https://github.com/Lakehouse-Typescript/claude-typescript/blob/main/FEATURES.md) · [Guide](https://github.com/Lakehouse-Typescript/claude-typescript/blob/main/GUIDE.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE)

## Quick start

Start with a local check of the CLI options and package version. Run these commands from the repository root before choosing a model.

```sh
npm ci
npm run build
node dist/cli.js --help
node dist/cli.js --version
```

### Trace a prompt through the code

Choose a project you trust. Set `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN` for Claude, or follow the [Ollama setup](GUIDE.md#run-with-ollama) for a local model. Ask this question from the repository root.

```sh
node dist/cli.js --permission-mode plan "How does a prompt reach the model?"
```

In plan mode, the model can read and search files to trace the prompt through the code. Use `-c` to continue the latest conversation in this directory.

## Review several files

Run a read-only review from the project root. Put related files next to each other so they share context.

```sh
node dist/cli.js --model opus --review src/index.ts src/tools.ts test/workflow.test.mjs
```

The provider receives numbered copies of the files you select. Each batch runs independently with file and shell tools disabled. The CLI prints findings as batches finish and saves a Markdown report under `~/.claude-typescript/reviews`. Repeat the same command to reuse completed batches. Changed inputs start a fresh review.

Each request has a default output allowance of 16,384 tokens. If the provider cuts a batch short, the CLI saves its partial output and retries smaller sections, up to four split levels. Use `--max-turns` to set the call limit per run (default 20), `--timeout-ms` for the deadline per batch, and `--append-system-prompt` for a specific focus. Provider billing applies to each request.

## Review permissions

The provider receives your prompts, project instructions and tool results. Use `--no-session-persistence` for an in-memory conversation. Review commands before approving them. Bash runs with your account’s file and network access.

## Command line

The `claude-ts` command accepts `--help` and `--version` before you connect to a provider. For a first review, use the read-only settings in [Review permissions](#review-permissions).

[Permissions](GUIDE.md#permissions) · [Terminal and API guide](GUIDE.md) · [Review script](examples/review.mjs) · [Development](GUIDE.md#development)

## Install from source

### Run the local CLI

After `npm install` and `npm run build` in the repository root, use these commands to see the options and version for `claude-ts`.

```sh
npm run --silent cli -- --help
npm run --silent cli -- --version
```

### Test the npm archive

Pack the checkout and install the archive in a temporary project. The final command prints the version of `claude-ts` from that project.

```sh
npm install
app=$(mktemp -d)
npm pack --silent --pack-destination "$app"
npm --prefix "$app" install "$app"/*.tgz
"$app/node_modules/.bin/claude-ts" --version
```

## Review a repository

The npm release `0.1.0` lacks `--review-repo`. Run `claude-ts --help` to check your installed CLI. If the flag is missing, build this checkout with `npm ci && npm run build` and use `node dist/cli.js --review-repo --dry-run src test` from its root.

From a Git checkout, preview the selected files and batch count locally. Run the second command to send those working-tree versions to the selected provider.

```sh
claude-ts --review-repo --dry-run src test
claude-ts --review-repo --model opus --review-jobs 3 --max-turns 100 src test
```

Omit the paths to select tracked JavaScript, TypeScript and Markdown throughout the checkout. Discovery skips hidden paths, node_modules, dist, build, coverage and vendor. Use explicit file names with `--review` for other formats. The preview lists deleted working-tree files under `skipped`. Each supplied path must match an eligible tracked file. Check the preview for sensitive content before sending.

Each run defaults to one concurrent request and a 20-call limit. Every provider request, including an automatic retry, counts toward the shared limit. Choose 1 to 8 concurrent batches with `--review-jobs`. Repeat the same review to resume after reaching the limit. The terminal reports token usage for this run and the number of reused batches. The final report follows batch order and links to a file list in `scope.json`. Each batch starts with a fresh conversation. Verify cross-file findings against the caller and the documented behavior.

If one batch times out or returns an incomplete answer, the CLI continues independent batches within the remaining budget. It lists failed batch IDs and exits with status 1. Repeat the command to reuse completed work. If a section is too large to split further, increasing `--max-output-tokens` starts a fresh review with a separate cache.

To check findings against a shared contract, add `--review-context GUIDE.md` or name a caller that defines the public behavior. Repeat the flag for multiple files. The combined context limit is 30,000 numbered characters. Each batch sends these files as supporting evidence, so include their repeated input in your budget. The preview lists the context for each batch.
