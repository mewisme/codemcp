param(
  [string]$WindowsWorkDir = (Join-Path $env:LOCALAPPDATA "CodeMCP\desktop-dev"),
  [switch]$UseInstalledRuntime
)

$ErrorActionPreference = "Stop"
$source = Split-Path -Parent $PSScriptRoot
$repo = Split-Path -Parent $source
$destination = [System.IO.Path]::GetFullPath($WindowsWorkDir)
if ($destination.StartsWith($source.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase) -or
    $destination -eq $source) {
  throw "WindowsWorkDir must be outside the source tree."
}

foreach ($command in @("pnpm.cmd", "cargo.exe", "robocopy.exe")) {
  if (-not (Get-Command $command -ErrorAction SilentlyContinue)) {
    throw "Missing Windows prerequisite: $command"
  }
}

# The development runtime is the current WSL Go source tree (go run .).
# The installed cm executable is reserved for released runtimes, and is
# never overwritten or rebuilt by this dev launcher.
if (-not $UseInstalledRuntime) {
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
  Write-Host "Stop with Ctrl+C. Re-run this script to sync subsequent WSL source changes."
  & pnpm.cmd native:dev
  if ($LASTEXITCODE -ne 0) { throw "Tauri dev exited with code $LASTEXITCODE" }
} finally {
  Pop-Location
}
