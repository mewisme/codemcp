# Run the Desktop app and the Go runtime natively on Windows (no WSL).
# The launcher builds the Go CLI from this checkout into
# %LOCALAPPDATA%\codemcp\desktop-dev and rebuilds it when Go sources change.
$ErrorActionPreference = "Stop"
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "../..")).Path

$env:CODEMCP_DESKTOP_NATIVE_DEV_ROOT = $repoRoot
# WSL development overrides must not capture a native session.
Remove-Item Env:CODEMCP_DESKTOP_WSL_DEV_DISTRIBUTION -ErrorAction SilentlyContinue
Remove-Item Env:CODEMCP_DESKTOP_WSL_DEV_ROOT -ErrorAction SilentlyContinue

Push-Location $repoRoot
try {
    & pnpm --dir desktop native:dev @args
    exit $LASTEXITCODE
} finally {
    Pop-Location
}
