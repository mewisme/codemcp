# Contributing

By participating you agree to the [Code of Conduct](CODE_OF_CONDUCT.md). Report vulnerabilities privately as described in [SECURITY.md](SECURITY.md); get help via [SUPPORT.md](SUPPORT.md).

- Work on the `vscode` branch; do not change `main` (it holds an unrelated product).
- Use Conventional Commits with a component scope (`gateway`, `mcp`, `coordinator`, `workspace`, `ui`, `tunnel`, ...). Describe what
  the diff changes. One logical change per commit, with its tests.
- Before committing run `pnpm lint && pnpm typecheck && pnpm test`, and `pnpm test:host` for extension or gateway changes.
- Toolchain, commands, test layers and code conventions: [docs/development/building-and-testing.md](docs/development/building-and-testing.md).

## No secrets, no local data

Never commit tunnel keys, tokens, credentials, personal paths, logs or fixtures taken from real projects. Secrets live in VS Code
SecretStorage on the local UI host and reach the gateway over local IPC; they are never put in argv, URLs, settings or logs (the
Cloudflare tunnel token lives in the gateway's memory only). `scripts/package.mjs` fails when a VSIX contains developer paths,
source maps or secret-looking files.

## Compatibility rules

- CodeMCP supports **Microsoft Visual Studio Code only** (Stable and Insiders). Do not add code, tests or documentation for
  Cursor, Windsurf, VSCodium or other derived editors, and do not add editor-brand detection.
- `engines.vscode` is `^1.147.0`. A proposed API is never required; anything newer than the pinned `@types/vscode` is
  feature-detected inside a guard (members may throw, not just be undefined).
- The extension, the protocol packages, the integration tests and the Cargo workspace share one version (`pnpm versions:check`,
  `pnpm versions:set <x.y.z>`); components refuse to talk across versions at runtime.
- There are no extension commands between the UI side and the workspace side; hidden test hooks `_codemcp.*` exist only outside
  Production mode.

## Documentation

- Documentation is Markdown under `docs/`, indexed by [docs/README.md](docs/README.md). Add a new page to that index and link to it
  from the page that introduces it. Keep the root README short and move detail into `docs/`.
- Describe the product as it is: what the source, tests and scripts support. State plainly what is not tested or not provided, and
  never describe unrun behavior as production-ready. Do not add plans, roadmaps, progress reports or per-session evidence logs.
- Write professional technical English with sentence-case headings, one `#` title per file and relative links.
- Annotate every fenced code block with a language (`sh`, `json`, `ts`, `rust`, `mermaid`, `text`). Use placeholders such as
  `<port>` and `<token>`; never real credentials, hostnames, usernames or absolute local paths.
- Terminology: *CodeMCP* is the extension and its runtime; the *gateway* is the Rust process; an *MCP client* is a caller; a
  *chat task* is the workflow the person carries out by hand; a *managed agent* is the opt-in autonomous ChatGPT Web agent; the *owner* is the person who runs CodeMCP and approves its prompts.
- Screenshots live in `docs/images/`, are named `subject-theme.png`, and need meaningful alt text.
- User-visible changes go into [CHANGELOG.md](CHANGELOG.md).
