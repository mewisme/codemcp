param(
  [string]$Executable = "",
  [switch]$SkipBuild
)

$ErrorActionPreference = "Stop"
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

$desktopRoot = Split-Path -Parent $PSScriptRoot
$tauriRoot = Join-Path $desktopRoot "src-tauri"
$manifest = Join-Path $tauriRoot "Cargo.toml"
$sourceIsUnc = $desktopRoot.StartsWith("\\")

if (-not $SkipBuild) {
  Push-Location $desktopRoot
  try {
    if ($sourceIsUnc) {
      $desktopIndex = Join-Path $desktopRoot "dist\index.html"
      if (-not (Test-Path -LiteralPath $desktopIndex)) {
        throw "WSL-backed source requires the Desktop Vite assets first. Run 'pnpm --dir desktop build:desktop' from WSL, then rerun this acceptance."
      }
      Write-Host "Using Desktop Vite assets built by WSL; Windows pnpm is not invoked from a UNC path."
      $env:CARGO_INCREMENTAL = "0"
      $env:CARGO_TARGET_DIR = Join-Path $env:TEMP ("codemcp-desktop-windows-target-" + $PID)
    } else {
      & pnpm build:desktop
      if ($LASTEXITCODE -ne 0) { throw "Desktop Vite build failed" }
    }

    & cargo build --release --features custom-protocol --manifest-path $manifest
    if ($LASTEXITCODE -ne 0) { throw "Tauri release build failed" }
  } finally {
    Pop-Location
  }
}

if (-not $Executable) {
  if ($env:CARGO_TARGET_DIR) {
    $Executable = Join-Path $env:CARGO_TARGET_DIR "release\codemcp-desktop.exe"
  } else {
    $Executable = Join-Path $tauriRoot "target\release\codemcp-desktop.exe"
  }
}
if (-not (Test-Path -LiteralPath $Executable)) {
  throw "Desktop executable not found: $Executable"
}

$profileRoot = Join-Path $env:TEMP ("codemcp-webview-spike-" + $PID)
$resultPaths = New-Object System.Collections.Generic.List[string]

function Find-AutomationElementByName {
  param(
    [System.Windows.Automation.AutomationElement]$Root,
    [System.Windows.Automation.ControlType]$ControlType,
    [string]$Name
  )

  $condition = New-Object System.Windows.Automation.PropertyCondition(
    [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
    $ControlType
  )
  $elements = $Root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $condition)
  for ($index = 0; $index -lt $elements.Count; $index++) {
    $element = $elements.Item($index)
    if ($element.Current.Name -eq $Name) {
      return $element
    }
  }
  return $null
}

function Assert-Shell-And-Surface-Automation {
  param(
    [System.Diagnostics.Process]$Process,
    [switch]$ExerciseInput
  )

  $Process.Refresh()
  if ($Process.MainWindowHandle -eq [IntPtr]::Zero) {
    throw "Desktop probe did not expose a native main window"
  }

  $root = [System.Windows.Automation.AutomationElement]::FromHandle($Process.MainWindowHandle)

  $surfaceNames = @(
    "surface-primary input",
    "surface-child-1 input",
    "surface-child-2 input"
  )
  $surfaceEdits = @{}
  foreach ($name in $surfaceNames) {
    $edit = $null
    for ($attempt = 0; $attempt -lt 20 -and $null -eq $edit; $attempt++) {
      $edit = Find-AutomationElementByName $root ([System.Windows.Automation.ControlType]::Edit) $name
      if ($null -eq $edit) {
        Start-Sleep -Milliseconds 150
        $Process.Refresh()
        if ($Process.HasExited) {
          break
        }
        $root = [System.Windows.Automation.AutomationElement]::FromHandle($Process.MainWindowHandle)
      }
    }
    if ($null -eq $edit) {
      throw "Native child WebView input was not exposed through Windows UI Automation: $name"
    }
    $surfaceEdits[$name] = $edit
  }

  if ($ExerciseInput -and $null -eq $surfaceEdits["surface-primary input"]) {
    throw "Primary child WebView input is unavailable for the native input acceptance"
  }
}

function Invoke-WebViewProbe {
  param(
    [int]$Attempt,
    [switch]$ExerciseInput
  )

  $resultPath = Join-Path $env:TEMP ("codemcp-webview-spike-result-" + $PID + "-" + $Attempt + ".json")
  $resultPaths.Add($resultPath)
  $env:CODEMCP_DESKTOP_WEBVIEW_SPIKE = "1"
  $env:CODEMCP_DESKTOP_WEBVIEW_SPIKE_AUTOCLOSE = "1"
  $env:CODEMCP_DESKTOP_WEBVIEW_SPIKE_PROFILE_ROOT = $profileRoot
  $env:CODEMCP_DESKTOP_WEBVIEW_SPIKE_RESULT = $resultPath
  $env:CODEMCP_DESKTOP_WEBVIEW_SPIKE_INPUT_WAIT_MS = "8000"
  if ($ExerciseInput) {
    Set-Clipboard -Value "codemcp-clipboard"
    $env:CODEMCP_DESKTOP_WEBVIEW_SPIKE_EXTERNAL_INPUT = "1"
  } else {
    Remove-Item Env:CODEMCP_DESKTOP_WEBVIEW_SPIKE_EXTERNAL_INPUT -ErrorAction SilentlyContinue
  }

  $process = Start-Process -FilePath $Executable -PassThru
  Start-Sleep -Milliseconds 3000
  Assert-Shell-And-Surface-Automation -Process $process -ExerciseInput:$ExerciseInput

  $process.WaitForExit()
  if ($process.ExitCode -ne 0) {
    throw "WebView2 probe exited with code $($process.ExitCode)"
  }
  if (-not (Test-Path -LiteralPath $resultPath)) {
    throw "WebView2 probe did not write a result"
  }

  return Get-Content -LiteralPath $resultPath -Raw | ConvertFrom-Json
}

function Assert-True {
  param([bool]$Value, [string]$Name)
  if (-not $Value) {
    throw "WebView2 acceptance failed: $Name"
  }
}

try {
  $first = Invoke-WebViewProbe -Attempt 1
  Assert-True ($first.child_webviews -eq 3) "three child WebViews"
  foreach ($name in @(
    "bounds_round_trip",
    "resize_round_trip",
    "visibility_round_trip",
    "focus_round_trip",
    "ime_composition_round_trip",
    "shared_persistent_storage",
    "shared_session_cookie",
    "shared_persistent_cookie",
    "navigation_round_trip",
    "evaluation_round_trip",
    "react_shell_coexists"
  )) {
    Assert-True ([bool]$first.$name) $name
  }
  Assert-True (-not $first.profile_persisted_from_prior_run) "fresh profile starts without prior local storage"
  Assert-True (-not $first.persistent_cookie_persisted_from_prior_run) "fresh profile starts without prior persistent cookie"
  Assert-True (-not $first.native_webview2_fallback_required) "Tauri child WebView adapter"

  $second = Invoke-WebViewProbe -Attempt 2 -ExerciseInput
  foreach ($name in @(
    "bounds_round_trip",
    "resize_round_trip",
    "visibility_round_trip",
    "focus_round_trip",
    "keyboard_round_trip",
    "ime_composition_round_trip",
    "clipboard_round_trip",
    "shared_persistent_storage",
    "profile_persisted_from_prior_run",
    "shared_session_cookie",
    "shared_persistent_cookie",
    "persistent_cookie_persisted_from_prior_run",
    "navigation_round_trip",
    "evaluation_round_trip",
    "react_shell_coexists"
  )) {
    Assert-True ([bool]$second.$name) $name
  }
  Assert-True ($second.child_webviews -eq 3) "three child WebViews after restart"
  Assert-True (-not $second.native_webview2_fallback_required) "no native WebView2 fallback"

  $second | ConvertTo-Json -Depth 8
} finally {
  foreach ($path in $resultPaths) {
    Remove-Item -LiteralPath $path -Force -ErrorAction SilentlyContinue
  }
  Remove-Item -LiteralPath $profileRoot -Recurse -Force -ErrorAction SilentlyContinue
}
