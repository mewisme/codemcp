# Capability infrastructure

How upstream MCP servers and definition files (rules, prompts, agents, tools, workflows, profiles, bundles, plugins,
skills) are built, what was decided, what is not supported, and how to back out. Users read the
[Capabilities guide](../guides/capabilities.md); the file formats are in
[Capability configuration](../reference/capability-config.md); the threat model is in
[Security](../concepts/security.md#capabilities-upstream-servers-and-definition-files).

## Parts

| Part | Role |
| --- | --- |
| `crates/capability-config` | Pure parser and resolver (no file or network access): scopes, precedence, digests, lockfile, diagnostics |
| `crates/upstream` | MCP client over the SDK: stdio and Streamable HTTP, OAuth, size and time limits, process-tree cleanup |
| `crates/gateway/src/capabilities` | Trust, connections, dynamic tool registry, governance, profiles, composite tools and workflows |
| `extensions/codemcp/src/workspace/capabilities` | Reads and writes the files (trust, containment, unsaved buffers, git) and sends a bounded snapshot to the gateway |

## Decisions

- **ADR-1 Placement.** The gateway, the workspace host and the project files are on one host. `runOn` accepts
  `workspace` (default); `ui` is a diagnostic, not an execution path. Stdio servers are started by the gateway.
- **ADR-2 Config engine.** Parsing and resolution are a pure crate. The workspace host does every file read and write and
  pushes the sources with `capabilities.sync`.
- **ADR-3 SDK.** `rmcp` (client only, pinned exactly) sits behind the single wrapper crate `codemcp-upstream`, which
  negotiates `2026-07-28` and nothing else.
- **ADR-4 Names.** `mcp__<server>_<tool>`, `custom__<name>`, `workflow__<name>`, at most 64 characters; a sanitised,
  overlong or colliding name gets a hash suffix. Calls are routed by a binding table, never by splitting the name. A
  dynamic name can never shadow a native one.
- **ADR-5 `~/.cm`.** Other software also stores files there, so CodeMCP reads only its own names (`mcp.json`,
  `capabilities.json`, `capabilities.lock.json` and the definition folders) and never writes foreign files.
- **ADR-6 Classification.** An upstream tool is `network` unless a definition says otherwise. Upstream annotations are
  shown, never enforced. Only the global scope may lower a category; any scope may raise it.
- **ADR-7 Trust.** A server, project tool or project workflow is inert until the owner trusts its exact definition digest
  (for project scopes, in that workspace). Any change needs trust again. Disabling or removing a definition that uncovers
  a lower one with the same name does not connect the lower one until it is trusted again. In an untrusted VS Code
  workspace project definitions are never launched.
- **ADR-8 Unsupported, on purpose.** See [below](#unsupported).
- **ADR-9 Narrowing never widens in a gap.** Chosen profiles are saved in the gateway's private state
  (`capability-profiles.json`), as is the fact that a default profile was in force. Until a window has sent its sources
  again, a caller any of these may narrow is refused with a retryable error; a file that cannot be read leaves only the
  fixed tools. A caller's own skill selectors and excluded rules travel with each call (`contextFilter` in the execution
  envelope), and the workspace host filters its answer by name, not by reading the assembled text.

The official client conformance suite is pinned in `package.json`; `pnpm test:conformance` runs it against
`codemcp-upstream` (CI: `vscode-ci`, `tests` jobs). Its only expected failures are the multi round-trip request checks,
listed in `scripts/conformance-upstream.mjs`.

## Unsupported

| Not supported | What happens |
| --- | --- |
| MCP versions before `2026-07-28`, HTTP+SSE | The server is reported as incompatible; no downgrade |
| Multi round-trip requests (`input_required`), elicitation, sampling, roots | The call fails; nothing is advertised |
| Upstream progress, tasks, MCP Apps | Not forwarded |
| `listChanged` towards inbound clients | Stays `false`; a client lists again to see changes |
| `runOn: "ui"` | `UnsupportedRunOn` diagnostic |
| Executable plugins | `plugins/<name>.json` is metadata, listed as disabled, never run |
| Package integrity verification | A lock with `package` requires the exact `name@version` argument; `integrity` is recorded only |
| Private-network upstream servers | Refused; only loopback may use plain HTTP |
| Persistent session server switches | Kept in memory, gone after a gateway restart (chosen profiles are saved) |

## Turning it off, rollback and migration

- Set `codemcp.capabilities.enabled` to `false`: the gateway publishes no upstream or composite tools, resources or
  prompts, closes every upstream connection, and `.cm/skills` and `~/.cm/skills` are no longer read. Native tools behave
  as before. Files, trust decisions and stored secrets stay, so turning it on again restores the previous state.
- To turn off less: disable one server for the current session, set `enabled: false` or list it under
  `disabledServers` in `mcp.json`, or withdraw its trust.
- Installing an older CodeMCP needs no data migration: it ignores `mcp.json`, `capabilities*.json` and the new folders.
  Its private trust state and secrets are simply unused.
- Nothing is imported automatically. **Import** previews servers from `.vscode/mcp.json` and `.mcp.json`, writes a
  CodeMCP definition without secrets and leaves the source file alone; the server still needs trust and a credential.
- Removing an installed bundle deletes only the files that are unchanged since it was installed.
- Every file has `schemaVersion: 1`. An unknown field or version is an error for that file, not a guess.

## Risk register

| Risk | Severity | Mitigation | Residual |
| --- | --- | --- | --- |
| A trusted stdio server does anything the user can | High | Trust by digest, exact command shown, cleared environment, process tree killed | Not a sandbox |
| Rug pull: a server changes its tools or descriptions after trust | High | Approval, session grant and ticket are bound to definition and schema digest and runtime generation | Trust covers the definition, not the code behind it; pin versions |
| Prompt injection through descriptions, results, rules or prompts | High | Labelled untrusted; approvals show the real arguments; profiles only narrow | A model can still be persuaded |
| Unknown outcome after a timeout or disconnect | Medium | Reported as `unknown`, never retried | The owner must check the upstream system |
| Credential sent to the wrong server | High | Secrets bound to server and reference; OAuth bound to issuer, resource and definition digest | A trusted server receives its own credential |
| SSRF through a server or OAuth URL | High | Address pinned at connect, private and metadata ranges refused, redirects checked | Loopback servers are allowed by design |
| Callers of one window share upstream connections | Medium | Every call is governed per caller; subagents are denied unless the run names the server | Server-side session state is shared |
| Large or hostile responses | Medium | Transport, result, schema, server and concurrency limits | An oversized result is lost after the call took effect |
| SDK or protocol churn | Medium | One wrapper crate, exact pin, fake-server tests, pinned conformance suite | Upgrades are deliberate work |
| Multi round-trip servers do not work | Low | Listed as expected conformance failures | Unsupported until implemented |
