# Changelog (CodeMCP for VS Code)

This changelog covers the `vscode` branch only; the Go product on `main` keeps its own history.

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
