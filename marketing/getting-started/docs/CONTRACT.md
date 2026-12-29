# Production contract

`script/screenplay.json` holds every instruction and its time. `pnpm timeline` turns it into `src/timeline.json`, the one clock of picture,
sound, captions and chapters, in frames of 1/60 s. What the product and the providers do is decided by `docs/research/*.md`.

**No voice. No pictures of interfaces.** Every window is a live React component. The picture alone teaches everything.

## Story constants

| | |
|---|---|
| Project, folder, workspace | `task-board` for Claude and the build; `task-board-practice` for the practice client. The practice never changes `task-board` |
| Person | Maya, also `currentUser`. Other owners: Theo, Ines, Sam. Nine tasks, three are Maya's |
| Request (opening and build, word for word) | Add a "My tasks" filter. Keep it selected when I refresh the page, and test that it works. |
| First question | Which workspace is active? Read its README and tell me how to run the tests. |
| Main route | Claude on the web, OAuth on CodeMCP's temporary address. First grant Read; for the build Read, Write, Execute |
| Practice client | `Practice client`, all five permissions |
| Permission mode | Ask for Approval, never changed |
| Fixtures | `https://calm-river-demo.trycloudflare.com/mcp`, after a restart `quiet-meadow-demo`; Quick with Bearer `https://soft-lake-demo.trycloudflare.com/mcp`; `https://mcp.example.com/mcp`; `tunnel_example_7f3a`; `sk-example-not-a-real-key`; `cmcp_EXAMPLE_not_a_real_token`; `eyJ_EXAMPLE_not_a_real_tunnel_token` |
| Recorded answers | `demo/recorded/transcript.json`: edits, decisions, results, test output. Interfaces show this data |

## Picture

1920 x 1080. Bone stage, paper windows, ink type, clay signal: the look of "Once". Tokens in `src/lib/design.ts`.

- `clay` travels, waits, or needs a person. `green` came back or succeeded. `red` was refused or failed. Always with a word or an icon.
- VS Code is light (`themes.light`) for setup, permissions and decisions, and in the whole of `decide`. Dark (`themes.dark`) is for the manual loop of
  the opening and for the editor and terminal work of `build`. The theme changes only between shots, never while a page is on screen.
- Type: Funnel Display for titles, Instrument Sans for interface and instructions, JetBrains Mono for code. Chapter 88, instruction 54, support
  33, callout 28, code to be read 24-30 px on screen, no text to be read under 22 px.
- Every shot has its own staging: full window, macro detail, chat and editor side by side, diagram, full-bleed result. No row of equal slides.
- Introduce the screen, guide the eye, act, show the consequence, hold still. Something to read stays 0.35 s per word plus 1 s, with the camera at rest.
- Pointer 21-45 frames on a natural path, at least 20 frames of rest before a click, feedback 6-9 frames, dialogs 12-18, camera 33-54.
- Labels never cover text and never the thing they explain. One cursor. Windows slide, they do not fade; no double exposure of text.
- A chapter begins with `ChapterTitle` on the empty bone stage and ends on the empty bone stage, unless its brief says otherwise. The title becomes
  the breadcrumb at (96, 40). Usual place of `Say`: (96, 92). Usual window area: y 250-1040. Leave both when the shot is better for it.
- Interfaces are recreated and simplified: same labels, order, defaults, warnings and rules as the product; clutter may go, features are never invented.

## Code

- Time: `useT()` and `at("beat.id", seconds)`. Never Remotion's frame, never `<Sequence>`, no bare film frames, nothing random or stateful.
- `ui/Screen`: live interface, camera, marks, cursor. Elements with `data-a="name"` are the targets; their places are measured from the
  component itself. Anchor names are unique within a shot. Controls take their hover and press from `useTouch(name)`; the state after the click comes
  from `useT()`. Do not dissolve between two states of one page: let the page change.
- `ui/Window` is a window on the stage, `ui/Type` type, `ui/Chapter` the chapter title.
- `src/surfaces/` holds the interfaces. Each takes a `theme` and plain state props, fills its parent and works at any time. Default size of the
  VS Code window: 1280 x 760 CSS px, 13 px base type, enlarged by the camera.

| Folder | What | Owner |
|---|---|---|
| `src/surfaces/vscode/` | `VSCode` (title bar, activity bar, side bar, tabs, panel, status bar), `Explorer`, `ExtensionsView`, `CodeMcpSidebar`, `CodeEditor` (highlighting, line marks, diff), `Terminal`, `InputDialog`, `ModalDialog`, `controls.tsx` (Button, Switch, Checkbox, Field, Select, Badge) | Shell |
| `src/surfaces/codemcp/` | `ControlCenter` frame with menus, `Overview`, `Authentication`, `Clients`, `Tokens`, `TokenForm`, `TokenReveal`, `Connections`, `OpenAiTunnel`, `CloudflareNamed`, `NamedForm`, `CloudflareQuick`, `LocalMcp`, `Permissions` | Pages |
| `src/surfaces/decision/` | `ApprovalPage`, `ConsentPage` | Decide |
| `src/surfaces/clients/` | `Chat`, Claude and ChatGPT settings, OpenAI Platform, Cloudflare dashboard, `Browser`, the sign-in waiting page, a client's key field | Clients |
| `src/surfaces/board/` | the task board, drawn from the demo's own tasks and rules, with moving cards | Payoff |
| `src/ui/`, `src/lib/`, scripts | core | Lead |
| `src/ui/Signal.tsx` | the clay line that travels through the film | Opening |

- Chapters: one folder in `src/chapters/<id>/` with `index.tsx` and `plan.ts`. `plan.ts` is plain data with the shared frames and every audible event;
  the scene imports its frames from there. Imports in `plan.ts` end in `.ts`.
- Comments say why, not what changed.
