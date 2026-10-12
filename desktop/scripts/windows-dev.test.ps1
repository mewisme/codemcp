# Portable smoke tests for -SyncOnly and -Watch. Run with:
# pwsh -NoProfile -File desktop/scripts/windows-dev.test.ps1
$ErrorActionPreference = "Stop"

$repo = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$temporary = Join-Path $repo (".cm/tmp/windows-dev-sync-test-" + $PID)
$destination = Join-Path $temporary "windows-copy"
$global:windowsDevTestCopies = @()
$global:windowsDevTestRobocopyExit = 1

# Intercept external Windows commands so this test can run in PowerShell on
# WSL/Linux too, without launching (or stopping) a real Tauri dev session.
function robocopy.exe {
  param(
    [string]$From,
    [string]$To,
    [Parameter(ValueFromRemainingArguments = $true)]
    [string[]]$Options
  )
  $global:windowsDevTestCopies += [pscustomobject]@{ From = $From; To = $To; Options = $Options }
  $global:LASTEXITCODE = $global:windowsDevTestRobocopyExit
}
function pnpm.cmd { throw "Unexpected pnpm.cmd execution in -SyncOnly" }
function cargo.exe { throw "Unexpected cargo.exe execution in -SyncOnly" }
function wsl.exe { throw "Unexpected wsl.exe execution in -SyncOnly" }

try {
  New-Item -ItemType Directory -Force -Path (Join-Path $destination "src-tauri") | Out-Null
  Set-Content -LiteralPath (Join-Path $destination "package.json") -Value "{}"
  Set-Content -LiteralPath (Join-Path $destination "src-tauri/Cargo.toml") -Value ""

  & (Join-Path $PSScriptRoot "windows-dev.ps1") -WindowsWorkDir $destination -SyncOnly

  if ($global:windowsDevTestCopies.Count -ne 3) {
    throw "Expected three source-only sync operations; got $($global:windowsDevTestCopies.Count)"
  }
  foreach ($index in 0..2) {
    $relative = @("src", "src-tauri/src", "public")[$index]
    $copy = $global:windowsDevTestCopies[$index]
    $expectedFrom = [System.IO.Path]::GetFullPath((Join-Path (Split-Path -Parent $PSScriptRoot) $relative))
    $expectedTo = [System.IO.Path]::GetFullPath((Join-Path $destination $relative))
    if ($copy.From -ne $expectedFrom -or $copy.To -ne $expectedTo) {
      throw "Incorrect source or destination for $relative"
    }
    if ($copy.Options -notcontains "/MIR") {
      throw "The $relative sync must mirror removed/renamed files"
    }
    if ($copy.Options -notcontains "/XD" -or $copy.Options -notcontains "target") {
      throw "Source-only sync must exclude build caches"
    }
  }
  # A previously initialized Windows checkout may still have the old
  # src/desktop Vite root; source-only sync must update its root config too.
  foreach ($relative in @("vite.config.ts", "vite.shared.ts", "tsconfig.json", "tsconfig.app.json", "tsconfig.node.json")) {
    $actual = Join-Path $destination $relative
    $expected = Join-Path (Split-Path -Parent $PSScriptRoot) $relative
    if (-not (Test-Path -LiteralPath $actual -PathType Leaf) -or
        (Get-Content -LiteralPath $actual -Raw) -cne (Get-Content -LiteralPath $expected -Raw)) {
      throw "-SyncOnly must synchronize the current Desktop build config: $relative"
    }
  }
  Set-Content -LiteralPath (Join-Path $destination "vite.config.ts") -Value "legacy Desktop root: src/desktop"
  & (Join-Path $PSScriptRoot "windows-dev.ps1") -WindowsWorkDir $destination -SyncOnly
  if ((Get-Content -LiteralPath (Join-Path $destination "vite.config.ts") -Raw) -notlike '*import.meta.dirname, "src"*') {
    throw "-SyncOnly must replace an existing stale Vite root config"
  }

  $global:windowsDevTestCopies = @()
  $uninitialized = Join-Path $temporary "uninitialized"
  $failed = $false
  try {
    & (Join-Path $PSScriptRoot "windows-dev.ps1") -WindowsWorkDir $uninitialized -SyncOnly
  } catch {
    $failed = $_.Exception.Message -like "*not initialized*"
  }
  if (-not $failed -or $global:windowsDevTestCopies.Count -ne 0) {
    throw "-SyncOnly must reject an uninitialized Windows work directory without copying"
  }

  $global:windowsDevTestRobocopyExit = 8
  $global:windowsDevTestCopies = @()
  $failed = $false
  try {
    & (Join-Path $PSScriptRoot "windows-dev.ps1") -WindowsWorkDir $destination -SyncOnly
  } catch {
    $failed = $_.Exception.Message -like "*Source synchronization failed for src*"
  }
  if (-not $failed -or $global:windowsDevTestCopies.Count -ne 1) {
    throw "-SyncOnly must fail immediately when robocopy reports an error"
  }

  # The continuous watcher is deliberately polled, not FileSystemWatcher-
  # based: a WSL UNC source might not emit reliable Windows file events.
  # Exercise it on temporary source trees, not on real repository files.
  . (Join-Path $PSScriptRoot "windows-dev-sync.ps1")
  $sourceFixture = Join-Path $temporary "fixture"
  $uiFixture = Join-Path $sourceFixture "src"
  $rustFixture = Join-Path $sourceFixture "src-tauri/src"
  $publicFixture = Join-Path $sourceFixture "public"
  New-Item -ItemType Directory -Force -Path $uiFixture, $rustFixture, $publicFixture | Out-Null
  $uiFile = Join-Path $uiFixture "index.ts"
  $renamedFile = Join-Path $uiFixture "renamed.ts"
  Set-Content -LiteralPath $uiFile -Value "export const start = true"
  Set-Content -LiteralPath (Join-Path $rustFixture "main.rs") -Value "fn main() {}"
  Set-Content -LiteralPath (Join-Path $publicFixture "wallpaper.webp") -Value "wallpaper"
  foreach ($relative in (Get-DesktopDevConfigFiles)) {
    Set-Content -LiteralPath (Join-Path $sourceFixture $relative) -Value "config=$relative"
  }

  $before = Get-DesktopSourceSnapshot -Source $sourceFixture
  Set-Content -LiteralPath $renamedFile -Value "export const added = 1"
  $added = Get-DesktopSourceSnapshot -Source $sourceFixture
  if ($before -ceq $added) { throw "Watch snapshot must notice added files" }
  Move-Item -LiteralPath $renamedFile -Destination (Join-Path $uiFixture "moved.ts")
  $moved = Get-DesktopSourceSnapshot -Source $sourceFixture
  if ($added -ceq $moved) { throw "Watch snapshot must notice renamed files" }
  Remove-Item -LiteralPath (Join-Path $uiFixture "moved.ts")
  $deleted = Get-DesktopSourceSnapshot -Source $sourceFixture
  if ($before -cne $deleted) { throw "Watch snapshot must notice deletions" }
  Set-Content -LiteralPath (Join-Path $sourceFixture "vite.config.ts") -Value "root=src (formerly src/desktop)"
  if ($deleted -ceq (Get-DesktopSourceSnapshot -Source $sourceFixture)) {
    throw "Watch snapshot must notice Desktop Vite config changes outside src"
  }

  $global:windowsDevTestCopies = @()
  $global:windowsDevTestRobocopyExit = 1
  $global:windowsDevWatchTicks = 0
  function Start-Sleep {
    param([int]$Milliseconds)
    $global:windowsDevWatchTicks++
    switch ($global:windowsDevWatchTicks) {
      1 { Set-Content -LiteralPath $uiFile -Value "export const updated = 'different length'" }
      3 { Set-Content -LiteralPath (Join-Path $sourceFixture "vite.config.ts") -Value "root=src (source-root change during watch)" }
      6 { throw "EXPECTED_WATCH_STOP" }
    }
  }
  $stopped = $false
  try {
    Watch-DesktopSources -Source $sourceFixture -Destination $destination -IntervalMilliseconds 250 -DebounceMilliseconds 250
  } catch {
    $stopped = $_.Exception.Message -like "*EXPECTED_WATCH_STOP*"
  }
  if (-not $stopped -or $global:windowsDevWatchTicks -ne 6) {
    throw "Source watcher did not stay alive for subsequent changes"
  }
  if ($global:windowsDevTestCopies.Count -ne 6) {
    throw "Expected two change batches of frontend, Rust and public source mirroring, got $($global:windowsDevTestCopies.Count)"
  }
  foreach ($copy in $global:windowsDevTestCopies) {
    if ($copy.Options -notcontains "/MIR") { throw "Watcher must mirror source deletes and renames" }
  }
  Remove-Item Function:Start-Sleep

  # -SyncOnly -Watch must attach to an existing dev copy, sync once, and
  # remain active without invoking pnpm or restarting the native process.
  $global:windowsDevTestCopies = @()
  function Start-Sleep {
    param([int]$Milliseconds)
    throw "EXPECTED_ATTACH_STOP"
  }
  $stopped = $false
  try {
    & (Join-Path $PSScriptRoot "windows-dev.ps1") -WindowsWorkDir $destination -SyncOnly -Watch
  } catch {
    $stopped = $_.Exception.Message -like "*EXPECTED_ATTACH_STOP*"
  }
  Remove-Item Function:Start-Sleep
  if (-not $stopped -or $global:windowsDevTestCopies.Count -ne 3) {
    throw "-SyncOnly -Watch must perform a source-only initial sync, then watch without starting native dev"
  }

  # The full -Watch launcher also manages its watcher job lifecycle; it
  # must not start a second native:dev instance in the job.
  New-Item -ItemType Directory -Force -Path (Join-Path $destination "node_modules/.bin") | Out-Null
  Set-Content -LiteralPath (Join-Path $destination "node_modules/.bin/tauri.cmd") -Value ""
  $global:windowsDevTestCopies = @()
  $global:windowsDevTestNativeDevCalls = 0
  $global:windowsDevWatchJobStarted = 0
  $global:windowsDevWatchJobStopped = 0
  $global:windowsDevWatchJobRemoved = 0
  $originalCanvasArgs = $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS
  $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = "--disable-features=UnrelatedFeature"
  $global:canvasFlagsDuringDev = @()
  function pnpm.cmd {
    param([string]$Action)
    if ($Action -ne "native:dev") { throw "Unexpected pnpm action in -Watch: $Action" }
    $global:windowsDevTestNativeDevCalls++
    $global:canvasFlagsDuringDev += $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS
    $global:LASTEXITCODE = 0
  }
  function Start-Job {
    param([string]$Name, [scriptblock]$ScriptBlock, [object[]]$ArgumentList)
    $global:windowsDevWatchJobStarted++
    if ($Name -ne "CodeMCP-Desktop-Source-Watch" -or $ArgumentList.Count -ne 4) {
      throw "Unexpected watcher job configuration"
    }
    return [pscustomobject]@{ Id = 1 }
  }
  function Stop-Job {
    param($Job)
    $global:windowsDevWatchJobStopped++
  }
  function Remove-Job {
    param($Job, [switch]$Force)
    $global:windowsDevWatchJobRemoved++
  }
  & (Join-Path $PSScriptRoot "windows-dev.ps1") -WindowsWorkDir $destination -UseInstalledRuntime -Watch
  if ($global:windowsDevTestCopies.Count -ne 4 -or
      $global:windowsDevTestCopies[0].Options -notcontains "/E" -or
      @($global:windowsDevTestCopies | Select-Object -Skip 1 | Where-Object { $_.Options -notcontains "/MIR" }).Count -ne 0) {
    throw "Initial Windows launcher must follow its full copy with a source-root mirror to prune removed files"
  }
  if ($global:windowsDevTestNativeDevCalls -ne 1 -or
      $global:windowsDevWatchJobStarted -ne 1 -or
      $global:windowsDevWatchJobStopped -ne 1 -or
      $global:windowsDevWatchJobRemoved -ne 1) {
    throw "Full -Watch must launch native:dev once and stop its watcher job afterward"
  }
  if ($global:canvasFlagsDuringDev[0] -notlike "*--enable-features=CanvasDrawElement*" -or
      $global:canvasFlagsDuringDev[0] -notlike "*--disable-features=UnrelatedFeature*" -or
      $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS -ne "--disable-features=UnrelatedFeature") {
    throw "CanvasDrawElement dev flag must be enabled and the inherited browser arguments restored"
  }
  & (Join-Path $PSScriptRoot "windows-dev.ps1") -WindowsWorkDir $destination -UseInstalledRuntime -NoCanvasCapture
  if ($global:canvasFlagsDuringDev[1] -ne "--disable-features=UnrelatedFeature" -or
      $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS -ne "--disable-features=UnrelatedFeature") {
    throw "-NoCanvasCapture must leave the browser feature flags unchanged"
  }

  # Even when native:dev fails, the managed watcher must be stopped.
  function pnpm.cmd {
    param([string]$Action)
    if ($Action -ne "native:dev") { throw "Unexpected pnpm action: $Action" }
    throw "EXPECTED_NATIVE_DEV_FAILURE"
  }
  $failed = $false
  try {
    & (Join-Path $PSScriptRoot "windows-dev.ps1") -WindowsWorkDir $destination -UseInstalledRuntime -Watch
  } catch {
    $failed = $_.Exception.Message -like "*EXPECTED_NATIVE_DEV_FAILURE*"
  }
  if (-not $failed -or
      $global:windowsDevWatchJobStarted -ne 2 -or
      $global:windowsDevWatchJobStopped -ne 2 -or
      $global:windowsDevWatchJobRemoved -ne 2 -or
      $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS -ne "--disable-features=UnrelatedFeature") {
    throw "-Watch must stop and remove its background job when native:dev fails (failed=$failed, started=$global:windowsDevWatchJobStarted, stopped=$global:windowsDevWatchJobStopped, removed=$global:windowsDevWatchJobRemoved, args='$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS')"
  }

  Write-Output "windows-dev.ps1 -SyncOnly and -Watch: PASS"
  $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = $originalCanvasArgs
} finally {
  if (Get-Variable -Name originalCanvasArgs -ErrorAction SilentlyContinue) {
    $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = $originalCanvasArgs
  }
  Remove-Variable -Name windowsDevTestCopies -Scope Global -ErrorAction SilentlyContinue
  Remove-Variable -Name windowsDevTestRobocopyExit -Scope Global -ErrorAction SilentlyContinue
  foreach ($name in @("windowsDevWatchTicks", "windowsDevTestNativeDevCalls", "windowsDevWatchJobStarted", "windowsDevWatchJobStopped", "windowsDevWatchJobRemoved", "canvasFlagsDuringDev")) {
    Remove-Variable -Name $name -Scope Global -ErrorAction SilentlyContinue
  }
  if (Test-Path -LiteralPath $temporary) {
    Remove-Item -LiteralPath $temporary -Recurse -Force
  }
}
