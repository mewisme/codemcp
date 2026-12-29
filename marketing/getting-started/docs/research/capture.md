# The demo record: how it is made, and what it proves

No picture of an interface is in the film. Every window is drawn in code, from the real product as reference and with the data that
`demo/record.mjs` recorded: CodeMCP 0.6.0, the published `win32-x64` VSIX, in VS Code 1.151.1, on 2026-12-29.

## Commands

```sh
gh release download v0.6.0 -R mewisme/codemcp -p '*win32-x64.vsix' -D <folder>
CODEMCP_FILM_VSIX=<folder>/codemcp-0.6.0-win32-x64.vsix node marketing/getting-started/demo/record.mjs    # about 2 minutes, Windows
node marketing/getting-started/demo/check.mjs                                                             # seconds, needs Node and Chrome only
```

The recorder needs VS Code 1.151.1 in `integration-tests/.vscode-test` (`node integration-tests/run.mjs --versions 1.151.1`) and network
access for the Vue grammar. Every editor has its own user data, extensions, `CODEMCP_STATE_DIR` and `CODEMCP_CONFIG_DIR`. The owner's
editor and state are never used.

| File | What |
|---|---|
| `demo/task-board/` | the project before the film |
| `demo/feature.mjs` | every edit and command the clients send |
| `demo/recorded/transcript.json` | each call in order: `id`, client, workspace, tool, arguments, approval page and decision, result |
| `demo/recorded/consent.json` | the words of the three consent pages, before and after the permissions were ticked |
| `demo/recorded/terminal.json` | the two test runs as the terminal shows them |
| `demo/recorded/files.json` | the files each part changed, before and after |

## Verified by the recorder and the check

- Two OAuth clients (dynamic registration, PKCE) signed in and worked over HTTP in the default Code mode. Every approval was opened by a
  real call and answered on the real page.
- `Practice client` worked in `task-board-practice`: read, a denied edit that left the file unchanged, the corrected edit, `npm test`
  (2 pass), the Vue grammar, a breakpoint.
- `Claude` worked in `task-board`: the first question with Read only, then revoked (its next call was refused), signed in again with Read,
  Write and Execute, read two files, changed the filter rule, the board and the tests, and ran `npm test` (4 pass).
- `check.mjs` applies the same edits to a fresh copy and uses the page in a real browser: nine tasks and no button; nine tasks with the
  button; after the click Maya's three; after a reload still selected and the same three.

## Not real, or different from the film

- "Claude" is a test client with that name and Claude's redirect address. It asked for `read`; what Claude asks for is UNVERIFIED.
- The gateway served its sign-in pages for `calm-river-demo.example.com` on a local port. The record names
  `calm-river-demo.trycloudflare.com` instead. No tunnel was open.
- Practice and build ran in two editors with a gateway each. In the film they are two windows of one computer.
- claude.ai, ChatGPT, the OpenAI Platform, the Cloudflare dashboard and every tunnel are reconstructions without a live run.
- The trust question is VS Code 1.151.1's own text, read from its message file. The question "Do you trust the publisher" that VS Code
  asks at the first installation from a publisher is not shown.

An early capture run on 2026-12-29 opened a real Cloudflare Quick Tunnel for less than 25 seconds: the gateway drops a stored
`trycloudflare.com` address at the start and opens its own (`crates/gateway/src/oauth_manager.rs`, `OAuthManager::new`). Only a throw-away
project was behind it, OAuth was required and nobody signed in. `open` in `demo/kit.mjs` now refuses such an address.

## Control Center routes

Control Center → group menu → page. Route IDs are the `data-key` of the menu entry (`nav:<route>`).

| Group | Routes |
|---|---|
| Overview | `overview` |
| Work | `operations`, `subagent`, `plans`, `tools.activity` |
| Access | `connections` (tabs `overview`, `openai`, `named`, `quick`, `local`), `authentication` (tabs `methods`, `tokens`, `requests`, `clients`, `ids`), `permissions` |
| Integrations | `capabilities`, `browser`, `telegram` |
| System | `runtimes`, `diagnostics`, `settings`, `whatsNew`, `about` |

Forms open in their own editor tab: Create token, Edit of the Named Tunnel. Approval and consent pages open by themselves when a client asks.

## Pitfalls for the recorder

- The approval page is `.cc-decision-page`. `harness.approvalPage()` looks for "Request ID", which is now in a closed section.
- Press through the DOM; tabs and menus react to `pointerdown`. Tick checkboxes one at a time.
- An approval that is not answered in about 20 seconds is parked; the client collects it with `wait`.
- **A new sign-in does not replace an earlier grant.** The old one stays active until it is revoked.

## Do not say

- "Recorded with Claude" or "with ChatGPT".
- "Signing in again replaces the old permission."
- "You see a diff before every edit." `edit_file` shows the exact old and new text.
- "The terminal always opens." By default it opens only on errors.
