# Claude TypeScript — Terminal code review and Node.js library

Search a project, review patches and return to saved conversations from the terminal or TypeScript. This independent CLI works with Claude through the Anthropic Messages API and with local models through Ollama.

Node.js 22.15+ · [Quick start](#quick-start) · [Features](https://github.com/Lakehouse-Typescript/claude-typescript/blob/main/FEATURES.md) · [Guide](https://github.com/Lakehouse-Typescript/claude-typescript/blob/main/GUIDE.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE)

## Quick start

In this checkout, the help and version commands run locally.

```sh
npm ci
npm run build
node dist/cli.js --help
node dist/cli.js --version
```

Choose a project you trust. For Claude, set `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN` through your environment. Run a read-only question from the checkout, or follow the [Ollama setup](GUIDE.md#run-with-ollama).

```sh
node dist/cli.js --permission-mode plan "How does a prompt reach the model?"
```

Plan mode lets the model read and search files. The reply should trace the prompt through the project. Use `-c` to continue the latest conversation in this directory.

## Review permissions

The provider receives your prompts, project instructions and tool results. Use `--no-session-persistence` for an in-memory conversation. Review commands before approving them. Bash runs with your account’s file and network access.

[Permissions](GUIDE.md#permissions) · [Terminal and API guide](GUIDE.md) · [Review script](examples/review.mjs) · [Development](GUIDE.md#development)
