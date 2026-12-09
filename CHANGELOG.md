# Changelog (CodeMCP for VS Code)

This changelog covers the `vscode` branch only; the Go product on `main` keeps its own history.

## Unreleased (version stays 0.1.0; internal candidate, not published)

### Changed
- Cloudflare Named and Quick Tunnels now run inside the gateway as an embedded Rust connector (`crates/cf-tunnel`): no
  `cloudflared` to install, no child process, no origin port (requests are served in memory). The settings
  `codemcp.cloudflare.cloudflaredPath`, `cloudflaredSha256` and `named.originPort` are deprecated and ignored; the stored
  Named token keeps working. Named gains `authMode` (`access` or `oauth`, which publishes the OAuth origin in memory) and
  the status distinguishes "registered" from "route ready". QUIC only: with UDP blocked the tunnel stays `retrying`.
- The local MCP HTTP endpoint is now **off by default** and toggled at runtime with `codemcp.localHttp.enabled`: while off there
  is no listening socket, token or `mcp-endpoint.json`; enabling rotates the bearer token and disabling revokes it and its
  sessions. Existing users who relied on it must turn it on once.
- One extension (`mewisme.codemcp`, `extensionKind: ["workspace","ui"]`) and one VSIX per platform replace the UI and workspace
  extensions and the command bridge. The gateway and the single active workspace are per host machine.
- Browser tools use exactly two backends and never fall back from one to the other: the editor's Integrated Browser (default,
  through the public `editor-browser` debug session and its CDP proxy) and an installed Chromium-based browser that the user
  explicitly enabled and chose. Without either, tools report Unavailable.
- Agents are now chat tasks: conversations in ChatGPT Web or Claude Chat that the person carries out (sends the prompt, pastes
  the reply). Unattended use is recorded as `provider_blocked` because both providers' terms forbid it. Replies are untrusted.
- New Browser & Providers view with user-led sign-in, honest verification and the privacy mode confirmed before anything is sent.

### Removed
- The `codex` CLI agent backend, write-agent claims, isolated agent worktrees, `agent_integrate`, `agent_discard` and the
  `codemcp.agents.codexPath` setting.

### Fixed (hard-audit findings)
- Git commit plans commit exactly the approved content (blob ids recorded at plan time, trees verified), refresh the user's
  index under Git's lock protocol and accept only finished, passing test runs of the same tree as evidence.
- Edited URIs from language servers, rewrites and review fixes are canonicalized and checked again at apply time; saves and
  resulting text are observed per file and reported as partial or unverified instead of success.
- Output masking handles secrets split across chunks. A damaged native module is rejected against its integrity record
  before it is mapped (it killed the process with SIGBUS on Linux).

## 0.1.0 — release candidate 1 (unpublished)

### Added
- Rust MCP gateway managed by the UI extension: modern (`2026-07-28`) and legacy MCP revisions, loopback streamable HTTP,
  bearer authentication, Origin/Host protection.
- Single active workspace per machine across windows and editors, with generation fencing and blocked-handoff
  reconciliation; works with SSH, WSL and container workspace hosts through a paired bridge.
- Editor-native tools: read, list, search, diagnostics, symbols, definitions, references, git, edit, write, delete,
  rename, run command (visible terminal), with native approvals.
- OpenAI Secure MCP Tunnel (wire protocol `2026-08-25`) and Cloudflare Named/Quick tunnels with Access JWT verification.
- Skills, project context and private SQLite memory with provenance.
- Agents (`codex` backend) with the MCP Tasks extension, claims, cancellation and a monitor.
- Managed isolated browser sessions (Chrome/Edge/Chromium) with approvals and untrusted-content marking.
- Native management views, diagnostics and categorized settings.
- Release tooling: package verification (paths, credentials, private references), checksums, CycloneDX SBOM, release
  manifest, `cargo deny` policy, build-path removal in release builds.

### Security
- Independent audit of the whole route; high and medium findings fixed (bridge pairing, approval completeness, narrow
  session grants, linear-time regex search, credential-file protection, git hardening, audit of abandoned calls, window
  takeover refusal). Residual risks are listed in `docs/security.md`.

### Known limitations
- Real OpenAI service and Cloudflare Named Tunnel runs were not possible; the `claude` agent backend is not implemented;
  packages are unsigned; only `win32-x64` and `linux-x64` are built and tested.
