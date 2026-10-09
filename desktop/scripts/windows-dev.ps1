param(
  [string]$WindowsWorkDir = (Join-Path $env:LOCALAPPDATA "CodeMCP\desktop-dev"),
  [switch]$UseInstalledRuntime,
  [switch]$SyncOnly
)

$ErrorActionPreference = "Stop"
$source = Split-Path -Parent $PSScriptRoot
$repo = Split-Path -Parent $source
$destination = [System.IO.Path]::GetFullPath($WindowsWorkDir)
if ($destination.StartsWith($source.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase) -or
    $destination -eq $source) {
  throw "WindowsWorkDir must be outside the source tree."
}

# Source-only synchronization is invoked from another PowerShell session while
# the original pnpm native:dev process continues watching the Windows copy.
$prerequisites = if ($SyncOnly) { @("robocopy.exe") } else { @("pnpm.cmd", "cargo.exe", "robocopy.exe") }
foreach ($command in $prerequisites) {
  if (-not (Get-Command $command -ErrorAction SilentlyContinue)) {
    throw "Missing Windows prerequisite: $command"
  }
}

# The development runtime is the current WSL Go source tree (go run .).
# The installed cm executable is reserved for released runtimes, and is
# never overwritten or rebuilt by this dev launcher.
if (-not $SyncOnly -and -not $UseInstalledRuntime) {
  $wslPath = [regex]::Match($repo, '^\\\\wsl(?:\.localhost|\$)\\([^\\]+)\\(.+)$', [System.Text.RegularExpressions.RegexOptions]::IgnoreCase)
  if (-not $wslPath.Success) {
    throw "Automatic go run detection requires a WSL UNC checkout. Use -UseInstalledRuntime for released CodeMCP installations."
  }
  $distribution = $wslPath.Groups[1].Value
  $linuxRepo = "/" + ($wslPath.Groups[2].Value -replace '\\', '/')
  if (-not (Get-Command wsl.exe -ErrorAction SilentlyContinue)) {
    throw "Missing Windows prerequisite: wsl.exe"
  }
  $env:CODEMCP_DESKTOP_WSL_DEV_DISTRIBUTION = $distribution
  $env:CODEMCP_DESKTOP_WSL_DEV_ROOT = $linuxRepo
  Write-Host "WSL Go dev runtime: $distribution ($linuxRepo) via go run ."
}

# Tauri watches local Rust sources and rebuilds its native application; Vite
# watches local frontend sources and performs HMR. Do not start a second dev
# process, touch dependency manifests, or copy build caches in this mode.
if ($SyncOnly) {
  if (-not (Test-Path -LiteralPath (Join-Path $destination "package.json")) -or
      -not (Test-Path -LiteralPath (Join-Path $destination "src-tauri\Cargo.toml"))) {
    throw "Windows dev copy is not initialized at $destination. Run windows-dev.ps1 without -SyncOnly first."
  }

  foreach ($relativePath in @("src", "src-tauri\src")) {
    $from = Join-Path $source $relativePath
    $to = Join-Path $destination $relativePath
    if (-not (Test-Path -LiteralPath $from -PathType Container)) {
      throw "Missing source directory: $from"
    }
    # Mirror only source directories to pick up deletes/renames as well as
    # edits. Never mirror the Windows workspace root or src-tauri/target.
    & robocopy.exe $from $to /MIR /NFL /NDL /NJH /NJS /NP /XD node_modules target dist .git /XF *.tsbuildinfo
    if ($LASTEXITCODE -ge 8) { throw "Source synchronization failed for $relativePath (robocopy exit $LASTEXITCODE)" }
  }

  Write-Host "Synced frontend and Rust sources to $destination."
  Write-Host "If pnpm native:dev is running, Vite/Tauri will pick up the changes. No process was stopped or started."
  return
}

# UNC paths are not reliable working directories for Windows cmd.exe, pnpm,
# and Cargo incremental builds. Keep a Windows-local working copy and caches.
New-Item -ItemType Directory -Force -Path $destination | Out-Null
& robocopy.exe $source $destination /E /NFL /NDL /NJH /NJS /NP /XD node_modules target dist .git /XF *.tsbuildinfo
if ($LASTEXITCODE -ge 8) { throw "Source synchronization failed (robocopy exit $LASTEXITCODE)" }

Push-Location $destination
try {
  if (-not (Test-Path "node_modules/.bin/tauri.cmd")) {
    & pnpm.cmd install --frozen-lockfile
    if ($LASTEXITCODE -ne 0) { throw "pnpm install failed" }
  }

  Write-Host "Starting Windows Tauri development from $destination"
  Write-Host "Stop with Ctrl+C. Use -SyncOnly in another PowerShell to sync WSL source edits without restarting dev."
  & pnpm.cmd native:dev
  if ($LASTEXITCODE -ne 0) { throw "Tauri dev exited with code $LASTEXITCODE" }
} finally {
  Pop-Location
}
