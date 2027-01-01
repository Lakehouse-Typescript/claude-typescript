# Claude TypeScript

Search a codebase, review a patch or pick up a conversation where you left off. The independent CLI and TypeScript library work with Claude through the Anthropic Messages API and with local models through Ollama.

Node.js 22.15+ · [Quick start](#quick-start) · [Install from source](#install-from-source) · [CLI](#command-line) · [Features](https://github.com/Lakehouse-Typescript/claude-typescript/blob/main/FEATURES.md) · [Guide](https://github.com/Lakehouse-Typescript/claude-typescript/blob/main/GUIDE.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE)

## Quick start

Build the CLI at the repository root, then check the available options and package version. These commands run locally.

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

## Review permissions

The provider receives your prompts, project instructions and tool results. Use `--no-session-persistence` for an in-memory conversation. Review commands before approving them. Bash runs with your account’s file and network access.

## Command line

The `claude-ts` command accepts `--help` and `--version` before you connect to a provider. For a first review, use the read-only settings in [Review permissions](#review-permissions).

[Permissions](GUIDE.md#permissions) · [Terminal and API guide](GUIDE.md) · [Review script](examples/review.mjs) · [Development](GUIDE.md#development)

## Install from source

From the repository root, install this checkout in a temporary project. The last command prints the version of the installed `claude-ts` CLI.

```sh
npm install
app=$(mktemp -d)
npm pack --silent --pack-destination "$app"
npm --prefix "$app" install "$app"/*.tgz
"$app/node_modules/.bin/claude-ts" --version
```
