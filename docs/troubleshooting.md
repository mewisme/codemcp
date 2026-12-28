# Troubleshooting

**Language:** English · [Tiếng Việt](vi/troubleshooting.md).

| Symptom | Cause and fix |
| --- | --- |
| A window says "inactive" | Another window holds the active workspace. Activate this one; the other window's running operations finish first, or the handoff blocks and asks you to reconcile ([coordination](concepts/coordination.md)) |
| The workspace is `blocked` | An effectful call had an unknown outcome. Check the workspace, then run **CodeMCP: Reconcile Blocked Workspace** ([coordination](concepts/coordination.md#recovery)) |
| "Another window still runs a different version of CodeMCP" | An extension update reached this window first. Reload or close the other windows; this one then connects by itself, or at once with **Restart Gateway** ([coordination](concepts/coordination.md#recovery)) |
| "Update CodeMCP" under the workspace name and in the status bar | A newer CodeMCP wrote the coordination database, and this version does not open it. Update the extension and reload the window; until then CodeMCP does not try again by itself. The database is kept as it is: do not delete it ([storage](reference/storage.md#upgrades)) |
| Deactivate is refused | MCP-owned processes, tests, debug or browser sessions or effectful calls are still running. Use the Operations page, or **Stop eligible & Deactivate** ([permissions and operations](guides/permissions-and-operations.md)) |
| A command or write was refused without a prompt | The prompt must show everything that will run. Split long commands or edit sets and avoid control or bidirectional text characters |
| A client cannot read `.env` or a key file | Credential files, and links that resolve to them, are never returned by read, search or outline tools ([tools](reference/tools.md)) |
| A call is denied by the permission mode | The mode in force refuses that category (Read Only refuses everything effectful). Change it with **CodeMCP: Set Permission Mode…** |
| The local endpoint does not answer | Local MCP HTTP is off by default. Enable `codemcp.localHttp.enabled` and copy a fresh connection; the token changes every time it is turned on ([local HTTP](connections/local-http.md)) |
| A tunnel stays `retrying` | The Cloudflare connector uses QUIC (UDP). With UDP blocked it never becomes `ready` and there is no HTTP/2 fallback ([Cloudflare](connections/cloudflare.md)) |
| OAuth consent says "Authorization failed" or the client reports it was not connected | Consent is shown in the window that holds the active workspace. With no active workspace the gateway denies at once; activate a workspace first ([OAuth](connections/oauth.md)) |
| Browser tools report Unavailable | Camoufox is not installed yet, is still downloading, or is not available for this platform. Open Runtimes & Assets (or Control Center → Browser) to install or reinstall it; no other browser is used ([browser](guides/browser.md)) |
| Memory or structural search is unavailable | The native module did not load on that host. File, search, edit, Git and command tools keep working. See Diagnostics in the Control Center |
| A subagent does not start | Subagents are off by default and need a model endpoint with a key. The Subagent page says what is missing ([Subagent](guides/subagent.md#when-subagents-are-not-available)) |
| A subagent run or its result is gone | Runs are kept in memory and are forgotten when the gateway restarts |
| The gateway connection failed and another version of CodeMCP is running, or the native module reports a build mismatch | The extension, gateway and native module must match exactly in version and protocol. Reload or close the windows that still run the other version; if it stays, reinstall one consistent package ([releasing](development/releasing.md#version-and-tag-policy)) |
| Tests fail with "unknown method" or "native module missing" | The staged gateway or native module is stale. After a Rust change run `node scripts/build-native.mjs --debug`; after a TypeScript change run `pnpm build:ts` ([building and testing](development/building-and-testing.md)) |
| `cargo build` fails with "failed to spawn `cmake`" | CMake is not on `PATH`; the WebAssembly grammars in `crates/ast` build the wasmtime C API with it |

**CodeMCP: Copy Diagnostics** copies a redacted summary (no local paths, URL queries or token-like strings) that is safe to
attach to a report.
