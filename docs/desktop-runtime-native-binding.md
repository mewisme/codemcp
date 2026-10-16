# Desktop runtime native binding and offline availability

Desktop uses the existing `DesktopProtocolClient` and `RuntimeTargetManager`. React's `DesktopRuntimeClient` is a typed consumer of the native `desktop_runtime_invoke` gateway. The Go runtime remains the canonical operation, authorization, confirmation and lifecycle owner. A target-bound authenticated protocol session binds runtime ID, RunID, target ID and session ID; the shell operator adapter additionally supplies the current native switch generation.

## Offline operation contract

The Rust launcher may inspect a single discovered target using the existing hidden Go `cm _desktop inspect` adapter, without React receiving the runtime's ticket, socket or private bearer. Native `down` and `restart` are **not generic shell commands**. They require:

- The trusted Tauri shell WebView (not an untrusted child WebView) and an explicit user confirmation.
- Exact expected target ID, native switch generation and inspected target state; all must match at execution time.
- An installed executable, no owner conflict and the Go target's advertised canonical lifecycle operation. The launcher re-inspects the target and passes a fixed bounded argument vector with the target ID, scope and Go confirmation.
- The existing bounded process timeout, output limits, kill-on-drop policy, Go-owned operation and renewed inspection. An ACK or a successfully submitted command does not prove component readiness; the UI refreshes native status.

`DesktopRuntimeTransport` fails before IPC when target ID, RunID or generation is missing, malformed or not a safe integer. The Rust online operation gateway independently enforces the connected target/run/generation binding before forwarding to the authenticated Go client. Go remains responsible for principal/workspace authorization and risk/confirmation semantics; neither Rust nor React can grant permissions from status eligibility.

## Availability and limitations

A missing **native** CLI executable is distinguished by the launcher's OS NotFound error and reported as the typed discovery issue `runtime_binary_missing` with `retryable=false`. An observed target with `binary_installed=false` yields `prerequisite_required`, not the normal Go configuration setup path. Other discovery errors, including WSL's inability to inspect `cm`, remain `unavailable` until their cause is proven, rather than being mislabeled as a successful install or a missing executable.

The runtime selection and setup UI can display existing discovered Go targets. **This does not enable clean-machine bootstrap.** An arbitrary executable found on PATH, environment override, developer-built WSL source or version string is not cryptographic proof of a verified release. The current native launcher therefore does not expose a new install/repair/uninstall execution route; those require explicit existing Go-owned typed eligibility and authenticated executable provenance. Uninit is distinct from uninstall. Verified no-`cm` resource acquisition and Windows/WSL multi-target provisioning belong to the distribution successor, while the current Desktop remains explicit about unsupported preconditions.

Regression protection includes strict Rust target/state/generation/confirmation/binary tests and native command error classification, Go Desktop target/operation protocol tests, TypeScript shared-client binding, native IPC serialization and missing-executable recovery tests. No alternate Desktop protocol, native installer, Go status store or cross-run fallback has been added.
