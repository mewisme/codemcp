# Frontend source layout

The frontend is organized by ownership rather than one flat `pages/` or `components/` directory.

- `features/<domain>/pages/` owns route-level screens and their colocated tests. Related screens share a domain (for example `workspaces` or `observability`).
- `components/layout/` contains app shell, theme, page layout and loading states.
- `components/data/` contains reusable tabular presentation.
- `components/display/` contains generic display and dialog helpers.
- `components/approvals/`, `components/settings/`, and `components/workspaces/` contain reusable domain-related UI.
- `components/ui/` holds unmodified shadcn registry primitives; `components/ui/custom/` holds wrappers or extended variants such as two-axis scrolling. Never add project-specific props or logic directly to generated shadcn source files.
- `desktop/` owns the native Tauri shell, WebSurfaces and onboarding flow. `mini-app/` owns the Telegram app.
- `lib/` owns transport, API, canonical presentation contracts and cross-feature utilities. `hooks/` holds cross-feature React hooks.
- `router.tsx`, `App.tsx`, and `main.tsx` remain in the root as web application entrypoints.

Use the `@/` alias for imports across these boundaries and relative imports for implementation details inside one feature. Add a new feature folder instead of placing another screen in a flat root directory. Keep tests beside their subject.

The move preserves route paths, native entrypoints, and backend contracts. Operation reachability uses feature page globs and must be updated if a new page ownership convention is introduced.
