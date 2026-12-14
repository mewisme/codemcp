# Changelog

All notable changes to CodeMCP for VS Code (the `vscode` branch; `main` holds an unrelated product). Release tags are `vX.Y.Z-vsc`; package versions carry no suffix.

## 0.3.0 - 2026-12-14

### Added

- **Telegram integration** (off until you add a bot token): watch CodeMCP from a private chat with your own bot. The bot token stays
  in the editor's secret storage; the gateway polls the Bot API, so there is no public endpoint. Pairing uses one short-lived code
  (QR, link or `/start <code>`) and nothing is paired until you approve the request in VS Code, with the Telegram user ID shown.
  Roles (owner, operator, viewer), per-account feature switches, notification preferences and an activity log live in
  Control Center > Telegram. See [Telegram](docs/integrations/telegram.md).
- A button-driven chat: `/menu` and sixteen commands (status, workspace, agents, operations, approvals, recent calls, usage,
  connections, diagnostics, accounts, stop, notify, account, ping, help) that edit one message in place, with refresh and
  self-refreshing views. Typing `/` lists the commands each account may use, in the bot's language (English or Vietnamese,
  matching the editor language at first setup and changeable in Control Center).
- An OAuth connection approved for one workspace no longer stays locked to it after you switch: its next call asks you, in the
  window that holds the new workspace, whether the connection may follow you. Approving moves it (permissions, tokens and expiry
  unchanged); denying leaves it where it was.
- Notifications with a shortcut to the matching screen for pending approvals, failed tool calls, agent state changes, editor
  connection changes and security notices. Stopping an operation or cancelling an agent from Telegram needs an explicit second
  confirmation and is off until you enable it. Telegram can never change settings, roles or permissions.

## 0.2.0 - 2026-12-14

### Added

- Call history: every tool call, from every ingress and from eval, is recorded in a durable local store with its input and result
  masked before they are queued; the store is bounded by age, count and size, survives restarts, and marks calls interrupted by a
  crash as `unknown`. A call also links to the process, test run or browser session it started.
- **Activity & Data** explorer in the Control Center: a live, searchable list of calls with a detail view, and the masked output of a
  running command followed live. See [Activity and call history](docs/guides/activity-and-call-history.md).
- Marketplace and Open VSX listing: the extension is categorised as AI, with keywords, a gallery banner, homepage, issue and Q&A links.

### Changed

- The Control Center and the approval page share one layout. Pages and forms now use the full width of the editor tab instead of a
  fixed maximum width, navigation and action buttons follow one responsive layout, and actions appear next to the item they act on.
- The extension description and README open with what you can do with CodeMCP rather than how it is built.

### Fixed

- The GitHub Release job downloads the release artifacts from the right repository.

## 0.1.0 - 2026-12-11

### Added

- Model-facing text in one reviewed place (`prompts/`): every tool description is a Markdown file embedded at build time (tool names, schemas and
  categories stay in Rust), detailed help guides are served read-only as `codemcp://help/<id>` through native `resources/read` and
  `resource_read` (including a status page rendered from the workspace host's own facts), and nine workflow templates are
  served through MCP `prompts/list` and `prompts/get` in both protocol eras (text only: they run nothing and grant nothing). The
  modern era now also carries the required caching hints on list and read results. The descriptions in `tools/list` are
  shorter than the literals they replace.
- Rust MCP gateway managed by the extension: modern (`2026-07-28`) and legacy MCP revisions, the Tasks extension, loopback
  streamable HTTP with bearer authentication and Origin/Host protection.
- One active workspace per machine across windows, with generation fencing, handoff and reconcile of blocked workspaces.
- Editor-native tools: read with revisions, list, search, diagnostics, symbols, definitions, references, structural AST search,
  verified edits, Git planning and atomic commits, debug and test tools, `run_command` in a visible terminal, all behind
  approvals.
- Permission modes (Read Only, Ask for Approval, Auto Execute, Trusted Workspace, Full Control), an operations view that lists
  and stops what is running, and release-blocker reporting on deactivation.
- OpenAI Secure MCP Tunnel client and embedded Cloudflare Named and Quick Tunnels (Access JWT verification or OAuth).
- Embedded OAuth 2.1 authorization and resource server with consent in the editor, scoped grants, revocation, automatic public
  address selection (Named Tunnel in OAuth mode, otherwise a Quick Tunnel) and a switch between them.
- Browser tools on the Integrated Browser or an opted-in installed browser; person-mediated chat tasks for ChatGPT Web and
  Claude Chat; opt-in managed ChatGPT Web agents with claims, scoped children and recovery.
- Skills, project context and private SQLite memory with provenance.
- Approvals and OAuth consent open a themed page directly (no notification or Quick Pick first) showing the exact command, file
  content or code with the shell that runs it; read-only **Open in Editor** and **Open Diff** previews open beside the page.
- A change journal of edits applied through CodeMCP (per-line salted digests and authors, in memory only, no source text),
  `changes_list`, line attribution and agent-aware commit drafts (`git_draft`, `git_commit_plan` with `draftId`) that reuse the
  existing approval and alternate-index commit; a Changes page with the editor's own diff and a read-only Capabilities page.
- Asset manager that provisions runtime programs (Bun first) after startup into private extension storage on the host that runs
  them: official `oven-sh/bun` release resolved to a concrete stable tag, SHA-256 from GitHub verified against the streamed archive
  (no digest, no install), safe extraction, smoke test before use, cross-window lock, last-known-good rollback and leases; the
  VSIX never contains Bun. Setting `codemcp.assets.autoDownload` turns automatic downloads off.
- **Runtimes & Assets** page in the Control Center: Bun's channel, installed release, size, verification exactly as recorded, last known good, download progress and speed and offline or rate-limit warnings, with Retry, Reinstall, Roll back, Clean up and Cancel download; the Python interpreter found (version and source, never a path); the grammar summary; the live eval kernels (runtime, idle or running, age; never code or owners) with Stop and Reset; what is unavailable and why; and the trust notes (eval is not a sandbox, where Bun comes from, Python is optional, remote hosts, offline). Every button is confirmed where it discards something and checked again by the workspace host.
- Settings `codemcp.eval.bun.enabled`, `.releaseChannel` (`latest`, `pinned`, `installed`) and `.version`, `codemcp.eval.python.enabled` and `.interpreter`, `codemcp.assets.updateCheckIntervalHours` and `codemcp.assets.maxCacheSizeMB`, all applied without a reload; turning a runtime off stops its kernels.
- `eval` can opt in to background jobs (`background: true`, `foregroundMs`): a cell still running after the foreground wait returns a job id, stays one stoppable cell in Operations with its original timeout, and its result is read with `eval_status {jobId}` (optionally waiting) or stopped with `eval_interrupt {jobId}`; the approval says the code keeps running, and a job ends with the workspace activation.
- Eval cells can start and orchestrate managed ChatGPT Web agents: `agent()` handles (`status`, `wait`, `cancel`, `output`, `send`), a `wait()` barrier with ordered per-handle results, and a bounded `workpool()` with dependency waves, priorities and cancellation, in both Python and Bun. Every start is an ordinary approved `agent_spawn` of the caller (scopes never exceed the caller's, depth 1, at most 8 starts and 4 working per eval call), agents end with the eval call, an unavailable backend is an explicit `UnsupportedCapability`, and `completion()`/`judge()` are not offered because CodeMCP has no model-completion capability.
- Eval rich output: pandas/polars tables, numpy arrays, matplotlib/PIL images, Bun records, image bytes and Blobs as bounded structured displays with a short model-readable summary; large images are stored as artifacts; long streams (100 MiB class) stay bounded, are kept as a capped paged artifact and every shortfall is reported.
- Running program downloads are operations (*Program download*): listed on the Operations page, stoppable, and never a blocker of Deactivate; code kernels and cells have their own filters there.
- Stored command output: `artifact_read` pages the complete masked output of a long command, process or test run.
- A bounded parse cache with incremental reparse for structural search, outline and rewrite, identical in results to the uncached engine.
- Sidebar views, the Control Center with settings forms, diagnostics, and English and Vietnamese localization.
- Release tooling: package verification (paths, credentials, private references), checksums, CycloneDX SBOM, release manifest,
  `cargo deny` policy, build-path removal in release builds.

### Changed

- The Cloudflare connector is embedded in the gateway: no `cloudflared`, no child process, no origin port. The settings
  `codemcp.cloudflare.cloudflaredPath`, `cloudflaredSha256` and `named.originPort` are ignored; a stored Named token keeps
  working. With UDP blocked the tunnel stays `retrying`.
- The local MCP HTTP endpoint is **off by default** and toggled at runtime with `codemcp.localHttp.enabled`. While off there is no
  listening socket, token or `mcp-endpoint.json`; enabling rotates the bearer token and disabling revokes it.
- One extension (`mewisme.codemcp`, `extensionKind: ["workspace","ui"]`) and one VSIX per platform. The gateway and the single
  active workspace are per host machine.
- Browser tools use exactly two backends and never fall back from one to the other.
- Chat tasks are conversations the person carries out by hand; unattended use is recorded as `provider_blocked`. Replies are untrusted.

### Security

- A permission mode change is saved before it takes effect and ends session grants in the same step.
- OAuth consent is bound to the window, workspace and activation generation it was requested for; OAuth settings changes are
  all-or-nothing and revoke the grants of a previous issuer only once the change is in force.
- Read, search, structural search, outline, hover, edit and instruction-file paths share one boundary that applies the
  credential-file rule to the canonical target, so links to credential files are refused.
- A timeout or cancellation of a process tree reports whether the tree is gone, has survivors or could not be inspected;
  unverified processes stay on record.
- Git commit plans commit exactly the approved content and refresh the user's index under Git's lock protocol.
- Deactivation is refused while any blocker remains, when the workspace host does not answer, or when a host resource is unproven;
  overlapping deactivations hold the quiesce fence until the last one ends, and open calls beyond the newest 500 rows stay listed.
- Output is masked before it is truncated, an unfinished private key stays suppressed across any number of chunks, and command
  and eval input is not recorded in logs unless `codemcp.logs.logInput` is turned on.
- Git filters that run custom commands are refused; Git output cut by a size limit is never reported as success.
- A new file cannot be created beneath a link that leads into a credential location, and percent-decoded paths are checked again
  for control characters.
- Execution logs are read in bounded pages, kept in a private user-only folder, protected from another window's cleanup while
  their window runs, and a cleared log cannot reappear. Stale gateway exit events cannot clear a newer gateway.
- Output masking handles secrets split across chunks; a damaged native module is rejected against its integrity record before
  it is loaded.

### Known limitations

- Packages are unsigned; only `win32-x64`, `linux-x64` and `darwin-arm64` (Apple silicon) are built.
- The real OpenAI service, a real Cloudflare Named Tunnel and the live ChatGPT and Claude pages are not covered by automated tests.
