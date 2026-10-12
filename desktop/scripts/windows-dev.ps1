param(
  [string]$WindowsWorkDir = (Join-Path $env:LOCALAPPDATA "CodeMCP\desktop-dev"),
  [switch]$UseInstalledRuntime,
  [switch]$SyncOnly,
  [switch]$Watch,
  [switch]$NoCanvasCapture,
  [ValidateRange(250, 60000)][int]$WatchIntervalMilliseconds = 1000
)

$ErrorActionPreference = "Stop"
$source = Split-Path -Parent $PSScriptRoot
$repo = Split-Path -Parent $source
. (Join-Path $PSScriptRoot "windows-dev-sync.ps1")
$destination = [System.IO.Path]::GetFullPath($WindowsWorkDir)
if ($destination.StartsWith($source.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase) -or
    $destination -eq $source) {
  throw "WindowsWorkDir must be outside the source tree."
}

# Source-only synchronization can be invoked once or watched continuously in
# another session. -Watch on the main launcher starts the same watcher as a job.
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

  Sync-DesktopSources -Source $source -Destination $destination

  Write-Host "Synced frontend and Rust sources to $destination."
  if ($Watch) {
    Watch-DesktopSources -Source $source -Destination $destination -IntervalMilliseconds $WatchIntervalMilliseconds
  } else {
    Write-Host "If pnpm native:dev is running, Vite/Tauri will pick up the changes. No process was stopped or started."
  }
  return
}

# UNC paths are not reliable working directories for Windows cmd.exe, pnpm,
# and Cargo incremental builds. Keep a Windows-local working copy and caches.
New-Item -ItemType Directory -Force -Path $destination | Out-Null
& robocopy.exe $source $destination /E /NFL /NDL /NJH /NJS /NP /XD node_modules target dist .git /XF *.tsbuildinfo
if ($LASTEXITCODE -ge 8) { throw "Source synchronization failed (robocopy exit $LASTEXITCODE)" }
# /E does not prune removed files from an existing Windows work copy. Follow
# the full config/manifests copy with the same source-root mirror as -SyncOnly,
# so the former src/desktop tree cannot survive the source-root migration.
Sync-DesktopSources -Source $source -Destination $destination

Push-Location $destination
$watchJob = $null
$originalWebviewArguments = $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS
try {
  if (-not (Test-Path "node_modules/.bin/tauri.cmd")) {
    & pnpm.cmd install --frozen-lockfile
    if ($LASTEXITCODE -ne 0) { throw "pnpm install failed" }
  }

  Write-Host "Starting Windows Tauri development from $destination"
  if ($Watch) {
    # Run the same source-only watcher in its own PowerShell job while pnpm
    # blocks the main session. The job is always stopped with native:dev.
    $watchLog = Join-Path $destination "windows-dev-watch.log"
    $scriptPath = $PSCommandPath
    $watchJob = Start-Job -Name "CodeMCP-Desktop-Source-Watch" -ScriptBlock {
      param($ScriptPath, $WorkDir, $Interval, $LogPath)
      try {
        & $ScriptPath -WindowsWorkDir $WorkDir -SyncOnly -Watch -WatchIntervalMilliseconds $Interval *> $LogPath
      } catch {
        "Source watcher stopped: $($_.Exception.Message)" | Out-File -FilePath $LogPath -Append -Encoding UTF8
        throw
      }
    } -ArgumentList $scriptPath, $destination, $WatchIntervalMilliseconds, $watchLog
    Write-Host "Automatic WSL source sync enabled. Watcher log: $watchLog"
  } else {
    Write-Host "Stop with Ctrl+C. Use -SyncOnly -Watch in another PowerShell to sync edits automatically."
  }
  # Dev only: Canvas UI's live DOM distortion needs the experimental Blink
  # HTML-in-canvas feature. Never set this in the packaged Tauri application.
  # WebView2 may still block the flag; Appearance probes the actual APIs.
  if (-not $NoCanvasCapture) {
    $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = (
      @($originalWebviewArguments, "--enable-features=CanvasDrawElement") |
      Where-Object { -not [string]::IsNullOrWhiteSpace($_) }
    ) -join " "
    Write-Host "Experimental CanvasDrawElement enabled for this dev WebView (if supported). Use -NoCanvasCapture to disable."
  }
  & pnpm.cmd native:dev
  if ($LASTEXITCODE -ne 0) { throw "Tauri dev exited with code $LASTEXITCODE" }
} finally {
  $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = $originalWebviewArguments
  if ($null -ne $watchJob) {
    Stop-Job -Job $watchJob -ErrorAction SilentlyContinue
    Remove-Job -Job $watchJob -Force -ErrorAction SilentlyContinue
  }
  Pop-Location
}
