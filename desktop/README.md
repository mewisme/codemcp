# Desktop frontend package (`desktop/`)

Shared React frontend package for CodeMCP Desktop, Browser Admin, and Telegram Mini App. The three products share React, TypeScript, Tailwind CSS, shadcn/Base UI/Radix primitives, tests, and selected domain presentation code while keeping separate entrypoints, transports, shells, and build artifacts.

The default Vite target is CodeMCP Desktop. Browser Admin and Telegram Mini App are explicit secondary targets so Go builds can produce only the embedded web assets they require without Rust or Tauri.

## Requirements

- Node.js 24+
- pnpm 11+

## Install and checks

```bash
pnpm --dir desktop install --frozen-lockfile
pnpm --dir desktop test
pnpm --dir desktop lint
pnpm --dir desktop typecheck
```

## Development targets

```bash
pnpm --dir desktop dev
pnpm --dir desktop dev:desktop
pnpm --dir desktop dev:admin
pnpm --dir desktop dev:mini-app
```

`dev` and `dev:desktop` use the Desktop Vite target. Admin and Mini App development always select their explicit configs.

## Build targets

```bash
pnpm --dir desktop build
pnpm --dir desktop build:desktop
pnpm --dir desktop build:admin
pnpm --dir desktop build:mini-app
pnpm --dir desktop build:embedded
```

Artifact ownership:

- `build` / `build:desktop` → `desktop/dist/`, launcher-private Desktop web assets.
- `build:admin` → `internal/interface/web/dist/`, embedded by the Go Browser Admin.
- `build:mini-app` → `internal/telegram/mini-app-dist/`, embedded by the Go Telegram adapter.
- `build:embedded` → Admin + Mini App only. Canonical Go build/test/run/up/restart/serve flows use this target and do not require Rust/Tauri.

The Desktop artifact is never copied into a Go embed directory.

## Entry and config ownership

- `vite.config.ts` — default Desktop target rooted at `src/desktop/`.
- `vite.admin-web.config.ts` — Browser Admin target using `index.html`.
- `vite.mini-app.config.ts` — Telegram Mini App target using `mini-app.html`.
- `vite.shared.ts` — shared React/Tailwind/alias configuration.

The existing Admin source remains under `src/` until shared transport/view extraction is performed. The Mini App remains under `src/mini-app/`.

Full backend/frontend workflow, CI gates, and release notes: [docs/development.md](../docs/development.md).

## Adding shadcn components

```bash
pnpm --dir desktop dlx shadcn@latest add button
```

UI primitives live under `src/components/ui/`.
