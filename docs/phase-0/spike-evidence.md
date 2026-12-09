# Spike evidence

> Historical record (phase 0). It mentions other editors because early research compared them; CodeMCP supports Microsoft Visual Studio Code only (ADR-0034), and the evidence files recorded on other editors were removed from `spikes/ext/evidence/`.

All prototypes live under `spikes/` and are **removable**; Phase 1 supersedes them. Paths below are repo-relative.
Raw JSON results (home paths scrubbed) are under `spikes/ext/evidence/`.

## S1 — UI ↔ Workspace command bridge (`spikes/ext`)

```text
node run-local.mjs --vscode <1.93.0|1.100.0|stable> --label <name>          # isolated profile
node run-local.mjs --exe <Cursor.exe> --current-session --label <name>      # logged-in profile
node run-wsl.mjs <Cursor.exe> Debian <label>                                # UI on Windows, workspace host in WSL
```

Result: every run ended with `failed: 0` after the final hardening (see matrix for editor/version cells).

| Check | Outcome |
| --- | --- |
| Call before bind | rejected `NotBound` |
| Forged window id / second bind | rejected |
| Unknown method / missing command | rejected / `command … not found` |
| Oversize result | callee-side cap (1 MiB) rejects; 900 KiB ok in 3–13 ms |
| 8 MiB *argument* | **delivered**: the platform imposes no practical cap, so the bridge must enforce its own |
| Throughput | 0.13 ms (local) – 0.37 ms (remote) per call, 200 parallel |
| Same-host duplicate registration | throws `already exists` |
| **Cross-host duplicate registration** | **succeeds; the caller's own host answers first** (`callerSawLocalImpostor: true`) |
| Identity echo (`windowInstanceId` + callee nonce) | detects a reply from the wrong party |
| `extensions.getExtension(workspace)` from UI host in a remote window | **undefined** — extension objects/exports do not cross hosts; commands do |

Wrong-window delivery: VS Code command registries are per window; a window can only reach its own UI and workspace
hosts. Cross-window coordination therefore needs a separate channel (S4); commands are used only between the two
companions of the same window.

Failures found and fixed while building the spike (these are the real lessons):

1. `extensionDependencies` from the UI companion on the workspace companion **did not resolve** in a remote window
   ("depends on … which is not loaded"). Switched to `extensionPack`.
2. A VSIX installed into an already-running remote server is not picked up until reload; a fresh server scan is fine.
3. A companion without `capabilities.untrustedWorkspaces` is not activated in an untrusted folder.
4. Some stable members throw `CANNOT use API proposal` on older editors instead of being `undefined`; all optional
   API use goes through a guard.

## S2 — managed Rust child lifecycle

`spikes/rust/gateway-spike` + `spikes/ipc/run.mjs` (Windows, WSL Ubuntu 24.04, WSL Debian 13): the child exits when
its parent is hard-killed (stdin EOF watch) and the owner lock is free afterwards. In editors: closing a window ended
the child on VS Code 1.93/1.100/1.149 and Cursor (current session); a hard-killed extension host also released the
child (Cursor, isolated run). Not covered: editor *crash* of the whole app on Linux/macOS, SSH drop (UI host is
local), and reload (reload kills the extension host, same path as the kill case; not separately run).

## S3 — NAPI-RS

`spikes/rust/napi-spike` (`napi` 3.17, N-API v9, async fn on the napi runtime, bundled SQLite). Loaded by Node 26 on
Windows x64 and Linux x64 (Ubuntu 24.04, Debian 13) via `spikes/ipc/napi-load.mjs`, and inside real extension hosts
(VS Code 1.93/1.100/1.149, Cursor local, Cursor + Debian remote host). A corrupt `.node` throws a catchable error (no
host crash) but **the message embeds an absolute path**, so diagnostics must be sanitized.

## S4 — local IPC

Windows: named pipe with a protected DACL (`D:P(A;;FA;;;<current user SID>)`, read back through `GetSecurityInfo`),
remote clients rejected (library default), `netstat` shows no TCP listener for the gateway pid. Unix: socket mode
`0600` in a `0700` directory (verified on Linux), no listener in `ss`. Two concurrent clients served; 10 MiB length
header and malformed JSON rejected without reading an unbounded body. Not covered: macOS; peer-credential
verification beyond filesystem/DACL permissions (Phase 2 adds `SO_PEERCRED` / client-token handshake).

## S5 — leases (`spikes/rust/lease`)

`cargo test -p lease` — 6 tests green on Windows and Linux: 120 rounds × 16 racing threads = exactly one winner each
round; 24 OS processes = exactly one winner; 8 threads × 150 randomized operations (activate, deactivate, safe and
unsafe transfer, holder-lost, reconcile, stale-token attacks) keep the audit invariants; `blocked` is never
self-released and stale generations are fenced; the owner file lock is exclusive and is released by a hard kill;
a corrupt database is an error, not silently recreated.

Finding: wall-clock timestamps are not monotonic (an audit based on them failed on WSL2). Ordering and fencing use
transaction order and the generation counter only; clocks are heuristics for staleness.
Performance note: `synchronous=FULL` on Windows makes the 1,920-contender test take ~70 s; acceptable for a lease
that changes on user action.

## S6 — editor APIs

See the matrix. Notable: PowerShell integration reports `1` for any failure (use Task/process adapter for exact
codes); bash reports exact codes; `sendText` returns `void`.

## S7 — Integrated Browser

* `vscode.d.ts` (1.146 types; `release/1.149` and `main` checked): **no browser API**. The Integrated Browser surface
  (`window.openBrowserTab`, `BrowserTab.startCDPSession`, …) is in `vscode.proposed.browser.d.ts` only.
* Runtime on 1.149: the members exist on the object but calling them throws `CANNOT use API proposal: browser`.
* `lm.tools` on 1.149 lists `open_browser_page`, `read_page`, `screenshot_page`, `navigate_page`, `click_element`,
  `type_in_page`, `list_browser_pages`; `lm.invokeTool('list_browser_pages')` succeeded from a plain extension;
  `open_browser_page` blocked on a confirmation (timeout without a human). These are editor-harness tools, not a
  versioned extension contract → `experimental / editor-specific`.
* Cursor 1.147: no `openBrowserTab`, `lm.tools` empty; browser control exists only via private `cursor.*` commands
  (not allowed).
