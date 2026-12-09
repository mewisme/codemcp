# ADR-0033: Three native views and one Control Center tab

Status: accepted. Supersedes the "no Webview" statement of earlier UI documentation. Evidence: `docs/audit/ui-refactor.md`.

## Context
The Activity Bar held ten trees. At a normal sidebar height Agents and Providers were below the fold, every row repeated its
state word, bind addresses and version lists sat next to the sign-in step, and clicking the gateway row restarted the
gateway. Nothing told a new user where to log in, and nothing said that a person sends every chat message.

## Decision
- **Sidebar: three native views** (`Workspace`, `Chat Agents`, `Providers`), compact TreeViews. A row is a name and a few
  words of state; what needs the person is a visible verb row under the item. Everything else is one click away.
- **Control Center: one editor WebviewPanel** with six destinations (`Overview`, `Chat Agents`, `Providers`, `Browser`,
  `Connections`, `Diagnostics`) and a `Tools & Data` group (`Activity & Approvals`, `Reviews & Experiments`, `Skills`,
  `Memory`). No capability lost its way in; the old lists live under `Tools & Data`.
- **One source of truth.** `src/ui/presentation/selectors.ts` turns real state into short summaries; the sidebar rows
  (`sidebar.ts`) and the page (`pages.ts`) are both built from them, so they cannot disagree. A missing answer is
  "unknown", cached facts are dropped the moment the gateway detaches, and a verified sign-in older than its lifetime is
  shown as needing a check.
- **The page is a renderer, never an authority.** The host sends it blocks of already sanitized text and allowlisted buttons.
  The page can send four message kinds (`ready`, `navigate`, `action`, `filter`), decoded strictly. An action is an id from
  a fixed table that maps to an existing extension command; the page cannot name a command, a gateway method or a path.
  Every command asks for its own confirmation, exactly as from the sidebar or the Command Palette. Strict CSP (`default-src
  'none'`, nonce script, local styles and fonts only, `form-action 'none'`), local resources only, `enableCommandUris`
  off, all text set with `textContent`. No token, key, cookie, URL query or local path is ever put in a block.
- **Status rows navigate; they never act.** The gateway row no longer restarts anything. `Restart Gateway…` is a verb
  (Command Palette, the gateway row's context menu, Diagnostics) and asks first, saying that requests are interrupted and
  the local token changes.
- **Refresh is by interest.** A fact is fetched only while something that shows it is visible; answers older than the
  newest request or from a gateway that is gone are discarded; listeners hear only about changed content. Nothing is polled
  while nothing is visible.
- **Honest chat wording.** The tasks surfaces say first that CodeMCP does not send messages: the person opens the chat,
  sends the prompt and pastes the reply back. Nothing is called automatic.
- Assets are bundled locally (an esbuild browser bundle, the editor's own codicon font). No framework, no CDN.

## Consequences
- A Webview is now part of the product, with its own threat model (`docs/security.md`). The page holds no state beyond
  which section is shown; reopening or reloading restores the section only.
- Ten commands' menu placements moved; every command still exists (two filter commands and one duplicate cancel command were
  retired; see `docs/audit/ui-refactor.md`).
- The icon font is CC BY 4.0 (`THIRD_PARTY_NOTICES.md`).

## Alternatives considered
- A Webview sidebar: rejected; native trees keep keyboard, theming and accessibility for free.
- Keeping ten views and shortening text: rejected; the structure was the problem.
- A UI framework in the page: rejected; about 300 lines of rendering do not justify the dependency or its supply chain.

Update (ADR-0035): the Control Center navigation is grouped as Core (Overview, Operations, Permissions, Connections), Integrations (Chat Tasks, Providers, Browser) and Advanced (Tools & Data, Diagnostics); the Chat Agents view is called Chat Tasks; the Workspace view gains one row for the permission mode and one for operations and waiting approvals. Confirmations are Quick Picks, not modal dialogs.
