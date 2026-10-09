# Portable smoke test for -SyncOnly. Run with:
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

  if ($global:windowsDevTestCopies.Count -ne 2) {
    throw "Expected two source-only sync operations; got $($global:windowsDevTestCopies.Count)"
  }
  foreach ($index in 0..1) {
    $relative = @("src", "src-tauri/src")[$index]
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

  Write-Output "windows-dev.ps1 -SyncOnly: PASS"
} finally {
  Remove-Variable -Name windowsDevTestCopies -Scope Global -ErrorAction SilentlyContinue
  Remove-Variable -Name windowsDevTestRobocopyExit -Scope Global -ErrorAction SilentlyContinue
  if (Test-Path -LiteralPath $temporary) {
    Remove-Item -LiteralPath $temporary -Recurse -Force
  }
}
