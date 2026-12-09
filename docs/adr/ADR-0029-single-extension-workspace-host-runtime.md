# ADR-0029: One extension; the runtime lives in the host that owns the workspace

Status: accepted. Supersedes ADR-0002 (two companions and a command bridge). Evidence: `docs/audit/evidence/topology-spike.md`.

## Context
The product shipped as two extensions (`codemcp-ui`, `codemcp-workspace`) tied by `extensionPack` and a command bridge. The
intended product is one installed extension. VS Code runs an extension id in exactly one host per window; `extensionKind`
only orders the preference (measured with Remote-WSL, see the evidence file; re-measured on official VS Code 1.149.1). So one extension cannot be a local
gateway and a remote workspace runtime at once.

## Decision
- One extension, id `mewisme.codemcp`, `extensionKind: ["workspace", "ui"]`: the extension runs where the workspace lives,
  which is the local host for a local window and the remote host for WSL, SSH and Dev Containers. VS Code installs the
  VSIX built for that host's platform, so one VSIX per target platform covers local and remote hosts.
- UI, gateway supervision, native tools and the workspace host run in that one extension host. The command bridge, its
  commands and the cross-extension discovery are removed: no other extension can call or impersonate a workspace entry
  point. The UI reaches the workspace runtime in-process through the same typed envelope (window id, deadline, size caps,
  pairing proof), so the interface and its contract tests are unchanged.
- The Rust gateway, coordinator election, tunnels and approvals are unchanged. They run on the host machine of the window.
  Windows on one machine still share one gateway and one active workspace (OS lock election). Windows on different
  machines (local and WSL, or two SSH hosts) each have their own gateway: the single-active-workspace guarantee is per
  gateway host, not global across machines.
- No second extension, no helper extension, no private editor API, no remote helper deployed through terminals.

## Consequences
- All tool parity is kept in every host (files, LSP, debug, tests, Git, processes, AST, edit).
- Not kept: one gateway shared by a local window and a remote window; graphical external browsers on headless hosts
  (SSH). The Integrated Browser works from remote hosts through the debug API; an external browser needs a graphical
  host and is reported `Unavailable` elsewhere.
- Users with the two old development extensions installed uninstall them manually (see `docs/release.md`); nothing is
  removed automatically.

## Alternatives considered
- `["ui"]` only: the gateway and browsers are local, but every workspace capability would have to go through public
  proxies (`workspace.fs`, tasks, terminals). Native edit/AST/Git/process primitives need real files and processes on the
  workspace machine. Rejected: breaks parity.
- A helper binary started on the remote machine through a hidden terminal, reached by `asExternalUri`: possible with
  public APIs, but it needs every remote platform inside each VSIX, an unauthenticated-by-default listener and a
  terminal-driven lifecycle. Rejected as fragile and wider in attack surface.
