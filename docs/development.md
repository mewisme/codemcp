# Development

## Bootstrap and verify

```bash
make bootstrap
make frontend-build
make check
make test
make test-race
make build
make generate
make check-generated
make security-gosec
```

`make check`, `make test`, and `make test-race` build embedded frontend assets first. Go tests use an isolated `CM_CONFIG_DIR`.

## Run from source

```bash
make run ARGS="status"
make tui
```

Developer builds are endpointless for product telemetry by default. Opt in explicitly when needed:

```bash
make build LOCAL_TELEMETRY_ENDPOINT=https://telemetry.mewis.me/v1/products/codemcp/events
```

Developer builds also leave the verified attribution email empty by default. This keeps CodeMCP development commits attribution-free even though product attribution settings default to enabled. Attribution injection can be exercised explicitly:

```bash
make build LOCAL_ATTRIBUTION_EMAIL=codemcp@example.com
```

Production release builds inject both telemetry endpoint and verified attribution email through release configuration.

## Standalone release verifier bootstrap

End users do not need Go or Cosign to install CodeMCP. The Unix and PowerShell bootstrap scripts download a small, statically linked verifier from the selected signed release, check its SHA-256 against an independently pinned constant in the script, then execute it to authenticate the signed checksum manifest. The Go CLI contains the same Sigstore verification authority for subsequent upgrades.

The release workflow builds the four `codemcp_verify_*` assets with Go **1.27.0** and deterministic flags, compares each binary against `scripts/release/bootstrap-verifier.sha256`, and includes them in both the published release assets and the signed checksum manifest. To change verifier code or its transitive build dependencies, first rebuild using `bash scripts/release/build-bootstrap-verifiers.sh <isolated-directory> --print-hashes`, review the resulting binary digests, and update the manifest plus the literal pins in `install.sh` and `install.ps1` in the same change. CI will reject any drift. Never obtain bootstrap trust pins from the release under verification. A release must publish these verifier assets before the corresponding bootstrap installer is deployed.

## Frontend assets

The shared frontend package lives under `desktop/`. Its default Vite build is the Desktop launcher web target:

```bash
pnpm --dir desktop build
```

That output stays private to the launcher at `desktop/dist/` and is never embedded by Go.

Canonical Go build/test/run/up/restart/serve flows instead use:

```bash
pnpm --dir desktop build:embedded
```

which builds only:

- Telegram Mini App → `internal/telegram/mini-app-dist/`

This embedded output is generated/ignored. CI Go-only jobs create deterministic minimal embed fixtures; the frontend job validates the Desktop build and the Mini App embedded target. Rust/Tauri is not required for these frontend or Go flows.

## Native Desktop shell

Native launcher work is isolated under `desktop/src-tauri/` and is not part of canonical Go build/test/run/release flows.

```bash
pnpm --dir desktop native:info
pnpm --dir desktop native:build
cargo fmt --manifest-path desktop/src-tauri/Cargo.toml -- --check
cargo check --manifest-path desktop/src-tauri/Cargo.toml
cargo clippy --manifest-path desktop/src-tauri/Cargo.toml --all-targets -- -D warnings
cargo test --manifest-path desktop/src-tauri/Cargo.toml --locked --all-targets
```

CI runs pinned Rust 1.99.0 format, check, Clippy and tests on Linux and Windows after preparing the Desktop frontend assets. Dedicated Go race and regression jobs cover agent lifecycle, background delivery, upstream, integrations and installer/release integrity. These checks do not package or sign the Tauri application. `native:dev` starts the Tauri shell with the Desktop Vite dev server. `native:build` performs a non-bundled native launcher build; installer/signing/release packaging is a separate release concern.

Fully native Windows development (Desktop app and Go runtime both on Windows, no WSL):

```powershell
.\scripts\dev\desktop.ps1
```

The script sets `CODEMCP_DESKTOP_NATIVE_DEV_ROOT` to the checkout and runs `native:dev`. The launcher builds the Go CLI with `go build` into `%LOCALAPPDATA%\codemcp\desktop-dev\<hash>\cm.exe`, rebuilds it when Go sources are newer, and does not enumerate WSL distributions. Select the **Native Windows** runtime target; Developer Mode then offers the same rebuild-and-restart flow as the WSL profile (`pnpm.cmd build:embedded`, `go build`, `cm.exe _desktop restart`). The source directory must be a local drive path (UNC and `\\wsl$` paths are rejected). Requires Go and pnpm on `PATH`.

Windows native WebView2 acceptance is available from a native Windows checkout:

```powershell
.\desktop\scripts\windows-webview-spike.ps1
```

The acceptance uses a temporary browser profile and creates three child WebViews in one Tauri window. It verifies exact bounds/resize, native visibility, focus, WebView2 key events and IME composition, Windows system-clipboard paste, session/persistent cookie sharing, storage persistence across restart, navigation/evaluation, and React-shell coexistence without exporting cookie values. Windows UI Automation independently confirms that all three child inputs are exposed. For a WSL-backed checkout, build `pnpm --dir desktop build:desktop` from WSL first; the PowerShell acceptance then compiles/runs the Windows native host with Cargo output on the Windows filesystem instead of invoking Windows `pnpm` on the UNC source path. Linux and macOS share the same native-host abstraction but do not inherit Windows WebView2 capability claims without platform-specific acceptance.

## Static/security checks

```bash
go mod verify
go mod tidy -diff
staticcheck ./...
govulncheck ./...
CM_CONFIG_DIR="$(mktemp -d)" go test ./...
```

CI additionally runs race tests, frontend lint/typecheck/tests/E2E/build, installer checks, native/cross builds, and release contract verification.

### Desktop runtime reference acceptance

The Go-side Desktop contract is testable without a launcher UI. The
`internal/runtime/desktopprotocol` reference client and
`internal/runtime/desktoptransport` fake hosts exercise the authenticated
protocol, independent control/stream reconnect, stale-session rejection,
cursor gap/resync, target switching, setup, notifications, and WebSurface
behavior.

```bash
CM_CONFIG_DIR="$(mktemp -d)" go test ./internal/runtime/desktopprotocol ./internal/runtime/desktoptransport
CM_CONFIG_DIR="$(mktemp -d)" go test -race ./internal/runtime/desktopprotocol ./internal/runtime/desktoptransport
```

Cross-platform transport changes should also compile the Desktop transport
tests for Windows and macOS. Native Windows CI runs the Named Pipe acceptance
test; Unix tests exercise the local socket and WSL loopback contracts on
Linux/WSL.

## Architecture overview

`docs/architecture/overview.architecture.json` is the Archify source model for the system overview. `overview-light.svg` and `overview-dark.svg` are the README exports from that single topology, with theme-specific Archify blueprint palettes. Update the source model and regenerate both exports when system boundaries change.

## Release ownership

Release artifacts use stable versionless filenames; the Git tag is the version identity. `.goreleaser.yaml`, `.github/workflows/release.yml`, and `scripts/release/` own the artifact matrix, checksums, signatures, and package metadata checks.

The Windows amd64 setup is compiled natively with the pinned Inno Setup toolchain on a Windows runner. It embeds the canonical release `cm.exe` only as a temporary bootstrap, delegates durable installation to `cm install`, and is staged back into the GoReleaser release so the same checksum/signature authority covers it. The setup does not own a Program Files tree, Add/Remove Programs entry, updater, or independent uninstall path. Repository builds do not require Authenticode signing or an Inno license secret.

## ChatGPT Web live smoke

The browser-backed ChatGPT integration has an opt-in live smoke for maintainers. Never run it in CI and never point it at the default CodeMCP state root. Use a dedicated temporary `CM_CONFIG_DIR`, configure the browser, ChatGPT Web integration, and Secure MCP Tunnel there, then run:

```bash
export CM_CONFIG_DIR="$(mktemp -d)"
go run . integration chatgpt-web login
```

Complete authentication in the plain CodeMCP-owned browser window, including any identity-provider or CAPTCHA interaction, then close that browser completely. A successful handoff reopens the same isolated profile under managed private CDP, verifies the server-authenticated Temporary Chat composer, prints only the allowlisted account name/email when available, and closes the one-shot verification browser cleanly. The account summary is not written to the auth marker or shown by later status/doctor commands. Setting `integrations.browser.minimized=true` keeps managed verification headful but starts and enforces its window minimized; the preceding interactive login always opens normally.

After login, use an MCP client connected to the same temporary CodeMCP state to spawn one `chatgpt-web` agent, then a second concurrent `chatgpt-web` agent. Confirm the first managed lease reuses the bootstrap page, the second agent adds exactly one sibling page, and completing either agent does not disconnect the other. The local browser fixture smoke validates both normal and minimized managed tab lifecycle without a ChatGPT account:

```bash
CM_CONFIG_DIR="$(mktemp -d)" CM_BROWSER_SMOKE=1 go test ./internal/integrations/browser -run TestLocalBrowserManagerSmoke -count=1 -v
```

Classify live failures before changing the browser architecture:

- **unauthenticated session** — `/api/auth/session` does not prove a valid current user; rerun interactive login;
- **login redirect** — managed verification returns to a sign-in route; rerun interactive login and close the browser only after sign-in finishes;
- **challenge** — managed verification encounters a browser challenge that cannot reach the verified Temporary Chat composer; fail closed and never automate or bypass the challenge;
- **connector unavailable** — authentication is valid but the configured Secure MCP Tunnel route is unavailable; repair connector configuration without repeating login unless auth also failed;
- **UI drift** — the authenticated page loads but the expected Temporary Chat/composer contract is absent; update the ChatGPT Web adapter after confirming the upstream UI change.

Do not upload the temporary browser profile, auth marker, session data, screenshots containing account identity, or live prompt/response content as CI artifacts.
