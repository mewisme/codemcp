# Troubleshooting

**Language:** English · [Tiếng Việt](vi/troubleshooting.md).

| Symptom | Cause and fix |
| --- | --- |
| A window says "inactive" | Another window holds the active workspace. Activate this one; the other window's running operations finish first, or the handoff blocks and asks you to reconcile ([coordination](concepts/coordination.md)) |
| The workspace is `blocked` | An effectful call had an unknown outcome. Check the workspace, then run **CodeMCP: Reconcile Blocked Workspace** ([coordination](concepts/coordination.md#recovery)) |
| Deactivate is refused | MCP-owned processes, tests, debug or browser sessions, chat tasks or effectful calls are still running. Use the Operations page, or **Stop eligible & Deactivate** ([permissions and operations](guides/permissions-and-operations.md)) |
| A command or write was refused without a prompt | The prompt must show everything that will run. Split long commands or edit sets and avoid control or bidirectional text characters |
| A client cannot read `.env` or a key file | Credential files, and links that resolve to them, are never returned by read, search or outline tools ([tools](reference/tools.md)) |
| A call is denied by the permission mode | The mode in force refuses that category (Read Only refuses everything effectful). Change it with **CodeMCP: Set Permission Mode…** |
| The local endpoint does not answer | Local MCP HTTP is off by default. Enable `codemcp.localHttp.enabled` and copy a fresh connection; the token changes every time it is turned on ([local HTTP](connections/local-http.md)) |
| A tunnel stays `retrying` | The Cloudflare connector uses QUIC (UDP). With UDP blocked it never becomes `ready` and there is no HTTP/2 fallback ([Cloudflare](connections/cloudflare.md)) |
| OAuth consent says "Authorization failed" or the client reports it was not connected | Consent is shown in the window that holds the active workspace. With no active workspace the gateway denies at once; activate a workspace first ([OAuth](connections/oauth.md)) |
| Browser tools report Unavailable | The Integrated Browser needs VS Code's public `editor-browser` debug type (1.147 and newer). Alternatively opt in to an installed browser in Control Center → Browser; it is never used automatically ([browser](guides/browser.md)) |
| Memory, structural search or chat tasks are unavailable | The native module did not load on that host. File, search, edit, Git and command tools keep working. See Diagnostics in the Control Center |
| Chat tasks wait for me | By design: CodeMCP never sends a prompt or reads a reply itself ([provider terms](concepts/provider-terms.md)) |
| Version mismatch (`incompatible`) | The extension, gateway and native module must match exactly in version and protocol; reinstall one consistent package ([releasing](development/releasing.md#compatibility-between-components)) |
| Tests fail with "unknown method" or "native module missing" | The staged gateway or native module is stale. After a Rust change run `node scripts/build-native.mjs --debug`; after a TypeScript change run `pnpm build:ts` ([building and testing](development/building-and-testing.md)) |
| `cargo build` fails with "failed to spawn `cmake`" | CMake is not on `PATH`; the WebAssembly grammars in `crates/ast` build the wasmtime C API with it |

**CodeMCP: Copy Diagnostics** copies a redacted summary (no local paths, URL queries or token-like strings) that is safe to
attach to a report.
