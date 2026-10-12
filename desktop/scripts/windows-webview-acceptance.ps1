# Windows-only acceptance for live native WebView2. Snapshot mode is
# read-only; AutoSmoke uses shell navigation, resize, and composer focus.
# No mode reads ChatGPT messages, cookies, credentials, URLs or draft text.
#
# Snapshot only:
#   pwsh -File ./scripts/windows-webview-acceptance.ps1 -SnapshotOnly
# Full interactive acceptance:
#   pwsh -File ./scripts/windows-webview-acceptance.ps1
#
# AutoSmoke also checks structural session continuity: both native WebView2
# documents retain their UI Automation identity and an enabled composer,
# without sign-in buttons, across park/restore/resize. Manual conversation-
# content checks remain available separately without being automated.
[CmdletBinding()]
param(
    [switch]$SnapshotOnly,
    [switch]$AutoSmoke
)

$ErrorActionPreference = "Stop"
if ($SnapshotOnly -and $AutoSmoke) {
    throw "-SnapshotOnly and -AutoSmoke are mutually exclusive."
}
if ([System.Environment]::OSVersion.Platform -ne [System.PlatformID]::Win32NT) {
    throw "Windows WebView2 acceptance must run on a live Windows desktop."
}

Add-Type -AssemblyName UIAutomationClient

function Get-DesktopRoot {
    $processes = @(Get-Process -Name "codemcp-desktop" -ErrorAction Stop |
        Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero })
    if ($processes.Count -ne 1) {
        throw "Require exactly one active CodeMCP Desktop window."
    }
    $process = $processes[0]
    if ($null -ne $script:desktopPid -and
        ($script:desktopPid -ne $process.Id -or
         $script:desktopHwnd -ne $process.MainWindowHandle.ToInt64())) {
        throw "The CodeMCP Desktop owner process/window changed during acceptance."
    }
    $script:desktopPid = $process.Id
    $script:desktopHwnd = $process.MainWindowHandle.ToInt64()
    $root = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$script:desktopHwnd)
    if (-not $root) {
        throw "Cannot inspect the CodeMCP Desktop window."
    }
    return $root
}

function Get-DesktopWebViews($root) {
    $condition = New-Object System.Windows.Automation.PropertyCondition(
        [System.Windows.Automation.AutomationElement]::ClassNameProperty,
        "WRY_WEBVIEW"
    )
    $items = $root.FindAll(
        [System.Windows.Automation.TreeScope]::Descendants, $condition
    )
    $result = @(
        for ($index = 0; $index -lt $items.Count; $index++) {
            $items.Item($index)
        }
    )
    if (-not $script:shellHwnd) {
        $navigation = New-Object System.Windows.Automation.PropertyCondition(
            [System.Windows.Automation.AutomationElement]::NameProperty,
            "CodeMCP Desktop navigation"
        )
        $shells = @($result | Where-Object {
            $null -ne $_.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $navigation)
        })
        if ($shells.Count -ne 1) {
            throw "Cannot uniquely identify CodeMCP Desktop shell WebView."
        }
        $script:shellHwnd = $shells[0].Current.NativeWindowHandle
    }
    $handles = @($result | ForEach-Object { $_.Current.NativeWindowHandle })
    if ($script:shellHwnd -le 0 -or
        @($handles | Select-Object -Unique).Count -ne $handles.Count -or
        @($handles | Where-Object { $_ -le 0 }).Count -gt 0 -or
        $script:shellHwnd -notin $handles) {
        throw "WebView2 native handles are missing, duplicated or detached."
    }
    return $result
}

function Get-WebViewGeometrySnapshot {
    $root = Get-DesktopRoot
    $rootRect = $root.Current.BoundingRectangle
    $items = @(Get-DesktopWebViews $root)
    $webviews = @(
        foreach ($item in $items) {
            $rect = $item.Current.BoundingRectangle
            $shell = ($item.Current.NativeWindowHandle -eq $script:shellHwnd)
            $intersectionWidth = [math]::Max(0, [math]::Min($rect.Right, $rootRect.Right) - [math]::Max($rect.Left, $rootRect.Left))
            $intersectionHeight = [math]::Max(0, [math]::Min($rect.Bottom, $rootRect.Bottom) - [math]::Max($rect.Top, $rootRect.Top))
            # Parked WebViews stay alive and may report IsOffscreen=False even
            # when their geometry is entirely outside the owner window.
            $presented = (
                $rect.Width -gt 0 -and $rect.Height -gt 0 -and
                ($intersectionWidth * $intersectionHeight) -ge ($rect.Width * $rect.Height * 0.85)
            )
            [pscustomobject]@{
                layer = if ($shell) { "shell" } else { "native" }
                native_window_handle = $item.Current.NativeWindowHandle
                x = [math]::Round($rect.X, 1)
                y = [math]::Round($rect.Y, 1)
                width = [math]::Round($rect.Width, 1)
                height = [math]::Round($rect.Height, 1)
                offscreen = $item.Current.IsOffscreen
                presented = $presented
            }
        }
    )
    $native = @($webviews | Where-Object { $_.layer -eq "native" })
    $presentedNative = @($native | Where-Object { $_.presented })
    [pscustomobject]@{
        captured_at = [DateTimeOffset]::UtcNow.ToString("o")
        window = [pscustomobject]@{
            x = [math]::Round($rootRect.X, 1)
            y = [math]::Round($rootRect.Y, 1)
            width = [math]::Round($rootRect.Width, 1)
            height = [math]::Round($rootRect.Height, 1)
        }
        native_count = $native.Count
        presented_native_count = $presentedNative.Count
        active_child_possible = ($presentedNative.Count -ge 2)
        panes = $webviews
    }
}

function Read-Acceptance($step, $instruction) {
    Write-Host ""
    Write-Host "$step" -ForegroundColor Cyan
    Write-Host "$instruction"
    do {
        $answer = (Read-Host "Done and verified? [y/n]").Trim().ToLowerInvariant()
    } while ($answer -notin @("y", "n"))
    $snapshot = Get-WebViewGeometrySnapshot
    $snapshot | ConvertTo-Json -Depth 5
    if ($answer -ne "y") {
        throw "Windows WebView2 acceptance incomplete at: $step"
    }
    return $snapshot
}

function Invoke-DesktopNavigation([string]$name) {
    $root = Get-DesktopRoot
    $shell = @(Get-DesktopWebViews $root | Where-Object {
        $_.Current.NativeWindowHandle -eq $script:shellHwnd
    })
    if ($shell.Count -ne 1) { throw "Desktop shell WebView is unavailable." }
    $typeCondition = [System.Windows.Automation.PropertyCondition]::new(
        [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
        [System.Windows.Automation.ControlType]::Button
    )
    $nameCondition = [System.Windows.Automation.PropertyCondition]::new(
        [System.Windows.Automation.AutomationElement]::NameProperty,
        $name
    )
    $buttonCondition = [System.Windows.Automation.AndCondition]::new(
        $typeCondition, $nameCondition
    )
    $buttons = $shell[0].FindAll(
        [System.Windows.Automation.TreeScope]::Descendants, $buttonCondition
    )
    if ($buttons.Count -ne 1) {
        throw "Cannot uniquely locate the $name button inside the Desktop shell."
    }
    $pattern = $buttons.Item(0).GetCurrentPattern(
        [System.Windows.Automation.InvokePattern]::Pattern
    )
    $pattern.Invoke()
    Start-Sleep -Milliseconds 1400
}

function Assert-SameNativeControllers($expected, $actual, $step) {
    $before = @($expected.panes | Where-Object { $_.layer -eq "native" } |
        ForEach-Object { $_.native_window_handle } | Sort-Object)
    $after = @($actual.panes | Where-Object { $_.layer -eq "native" } |
        ForEach-Object { $_.native_window_handle } | Sort-Object)
    if ($before.Count -lt 2 -or
        @($before | Where-Object { $_ -le 0 } | Select-Object -Unique).Count -gt 0 -or
        ($before -join ",") -ne ($after -join ",")) {
        throw "Native WebView2 controller was replaced during $step."
    }
}

function Assert-MatchingNativeGeometry($expected, $actual, $step, [double]$tolerance = 8) {
    Assert-SameNativeControllers $expected $actual $step
    foreach ($pane in @($expected.panes | Where-Object { $_.layer -eq "native" })) {
        $current = @($actual.panes | Where-Object {
            $_.native_window_handle -eq $pane.native_window_handle
        })
        if ($current.Count -ne 1 -or -not $current[0].presented) {
            throw "Native WebView2 was not presented during $step."
        }
        foreach ($field in @("x", "y", "width", "height")) {
            if ([math]::Abs($current[0].$field - $pane.$field) -gt $tolerance) {
                throw "Native WebView2 $field failed to restore during $step."
            }
        }
    }
}

function Assert-PresentedNativeGeometry($snapshot, $step) {
    $presented = @($snapshot.panes | Where-Object {
        $_.layer -eq "native" -and $_.presented
    })
    if ($presented.Count -lt 2) {
        throw "Primary and child WebViews are not both presented during $step."
    }
    $ordered = @($presented | Sort-Object width -Descending)
    $primary = $ordered[0]
    $child = $ordered[1]
    if ($primary.width -lt [math]::Max(400, $snapshot.window.width * 0.38) -or
        $primary.height -lt [math]::Max(300, $snapshot.window.height * 0.35) -or
        $child.width -lt 140 -or $child.height -lt 200) {
        throw "Native WebView geometry is collapsed during $step."
    }
    if ($primary.x + $primary.width -gt $child.x + 16) {
        throw "Primary WebView overlaps the managed-agent panel during $step."
    }
}

function Assert-NativeComposerFocus {
    $root = Get-DesktopRoot
    $bounds = $root.Current.BoundingRectangle
    $items = @(Get-DesktopWebViews $root)
    $originalFocus = [System.Windows.Automation.AutomationElement]::FocusedElement
    $focused = 0
    try {
        foreach ($item in $items) {
            if ($item.Current.NativeWindowHandle -eq $script:shellHwnd) { continue }
            $rect = $item.Current.BoundingRectangle
            if ($rect.Right -le $bounds.Left -or $rect.Left -ge $bounds.Right -or
                $rect.Bottom -le $bounds.Top -or $rect.Top -ge $bounds.Bottom) {
                continue
            }
            $editors = $item.FindAll(
                [System.Windows.Automation.TreeScope]::Descendants,
                (New-Object System.Windows.Automation.PropertyCondition(
                    [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
                    [System.Windows.Automation.ControlType]::Edit
                ))
            )
            if ($editors.Count -ne 1) {
                throw "Native WebView2 editor is missing or ambiguous."
            }
            $editor = $editors.Item(0)
            $editor.SetFocus()
            Start-Sleep -Milliseconds 200
            if (-not $editor.Current.HasKeyboardFocus) {
                throw "A presented native WebView2 composer failed to retain focus."
            }
            $focused++
        }
    } finally {
        if ($originalFocus) {
            try { $originalFocus.SetFocus() } catch {}
        }
    }
    if ($focused -lt 2) {
        throw "Cannot prove primary and child composer focus without two native editors."
    }
}

function Get-NativeSessionEvidence($snapshot) {
    # Read-only accessibility structure: no message text, URLs, cookies or
    # editable values. Stable Document RuntimeId is stronger evidence of
    # continuity than HWND equality alone (which survives page navigation).
    $root = Get-DesktopRoot
    $webviews = @(Get-DesktopWebViews $root)
    $documentCondition = [System.Windows.Automation.PropertyCondition]::new(
        [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
        [System.Windows.Automation.ControlType]::Document
    )
    $editCondition = [System.Windows.Automation.PropertyCondition]::new(
        [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
        [System.Windows.Automation.ControlType]::Edit
    )
    $buttonCondition = [System.Windows.Automation.PropertyCondition]::new(
        [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
        [System.Windows.Automation.ControlType]::Button
    )
    $evidence = @(
        foreach ($pane in @($snapshot.panes | Where-Object {
            $_.layer -eq "native" -and $_.presented
        })) {
            $matching = @($webviews | Where-Object {
                $_.Current.NativeWindowHandle -eq $pane.native_window_handle
            })
            if ($matching.Count -ne 1) {
                throw "Native WebView2 accessibility root is missing."
            }
            $webview = $matching[0]
            $documents = $webview.FindAll(
                [System.Windows.Automation.TreeScope]::Descendants,
                $documentCondition
            )
            $composers = $webview.FindAll(
                [System.Windows.Automation.TreeScope]::Descendants,
                $editCondition
            )
            if ($documents.Count -ne 1 -or $composers.Count -ne 1) {
                throw "Signed-in WebView2 document/composer is missing or ambiguous."
            }
            $composer = $composers.Item(0)
            if (-not $composer.Current.IsEnabled -or
                -not $composer.Current.IsKeyboardFocusable) {
                throw "WebView2 composer is not interactive."
            }
            $buttons = $webview.FindAll(
                [System.Windows.Automation.TreeScope]::Descendants,
                $buttonCondition
            )
            for ($index = 0; $index -lt $buttons.Count; $index++) {
                $name = $buttons.Item($index).Current.Name
                if ($name -match '^(Log in|Login|Sign in|Sign up)$') {
                    throw "WebView2 displayed an authentication action instead of the session."
                }
            }
            [pscustomobject]@{
                native_window_handle = $pane.native_window_handle
                document_runtime_id = [string]::Join(
                    ".", $documents.Item(0).GetRuntimeId()
                )
            }
        }
    )
    if ($evidence.Count -lt 2) {
        throw "Both primary and child signed-in document/composer are required."
    }
    return $evidence
}

function Assert-SessionContinuity($baseline, $current, [string]$step) {
    foreach ($expected in @($baseline)) {
        $match = @($current | Where-Object {
            $_.native_window_handle -eq $expected.native_window_handle
        })
        if ($match.Count -ne 1 -or
            $match[0].document_runtime_id -ne $expected.document_runtime_id) {
            throw "WebView2 page document was replaced during $step."
        }
    }
}

function Wait-NativePresentation($expected, [string]$step, [switch]$MatchGeometry) {
    # Route switches and native owner resize settle asynchronously. Observe
    # the final geometry with a bounded deadline, never pass merely because
    # the native HWNDs exist or because an intermediate frame looked correct.
    $watch = [System.Diagnostics.Stopwatch]::StartNew()
    $lastError = "Native geometry has not settled."
    $lastSnapshot = $null
    do {
        try {
            $snapshot = Get-WebViewGeometrySnapshot
            $lastSnapshot = $snapshot
            Assert-SameNativeControllers $expected $snapshot $step
            Assert-PresentedNativeGeometry $snapshot $step
            if ($MatchGeometry) {
                Assert-MatchingNativeGeometry $expected $snapshot $step
            }
            return $snapshot
        } catch {
            $lastError = $_.Exception.Message
            Start-Sleep -Milliseconds 250
        }
    } while ($watch.ElapsedMilliseconds -lt 8000)
    if ($lastSnapshot) {
        Write-Warning ("Last numeric WebView2 geometry during " + $step + ": " +
            ($lastSnapshot | ConvertTo-Json -Depth 5 -Compress))
    }
    throw "Native WebView2 failed to settle during ${step}: $lastError"
}

function Invoke-AutoSmoke($initial) {
    # Non-destructive automated coverage: route park/restore, owner resize,
    # native HWND, composer focus and same accessible document continuity.
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class CodeMCPWebViewAcceptance {
    [StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);
    [DllImport("user32.dll")] public static extern bool MoveWindow(IntPtr hwnd, int x, int y, int width, int height, bool repaint);
    [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hwnd, int command);
}
'@
    $handle = [IntPtr]$script:desktopHwnd
    $originalInitial = $initial
    $wasMaximized = [CodeMCPWebViewAcceptance]::IsZoomed($handle)
    $originalRect = New-Object CodeMCPWebViewAcceptance+RECT
    if (-not [CodeMCPWebViewAcceptance]::GetWindowRect($handle, [ref]$originalRect)) {
        throw "Cannot read original Desktop owner window bounds."
    }
    if ($wasMaximized) {
        # MoveWindow directly on a maximized HWND can change its outer RECT
        # without dispatching a normal Tauri/WebView2 client-area resize.
        # Exercise the user's real workflow: restore, resize, then re-maximize.
        [void][CodeMCPWebViewAcceptance]::ShowWindow($handle, 9)
        Start-Sleep -Milliseconds 800
        $initial = Wait-NativePresentation $originalInitial "restore from maximized"
    }
    $rect = New-Object CodeMCPWebViewAcceptance+RECT
    if (-not [CodeMCPWebViewAcceptance]::GetWindowRect($handle, [ref]$rect)) {
        throw "Cannot read Desktop owner window bounds."
    }
    $width = $rect.Right - $rect.Left
    $height = $rect.Bottom - $rect.Top
    if ($width -lt 1200 -or $height -lt 850) {
        throw "Desktop window is too small for a safe automated resize smoke."
    }
    $returnedToOpenAI = $false
    $baselineSession = $null
    try {
        Assert-PresentedNativeGeometry $initial "baseline"
        $baselineSession = @(Get-NativeSessionEvidence $initial)
        Invoke-DesktopNavigation "Settings"
        $parked = Get-WebViewGeometrySnapshot
        Assert-SameNativeControllers $initial $parked "route parking"
        if ($parked.presented_native_count -ne 0) {
            throw "Native WebView2 panels remained onscreen after route parking."
        }
        Invoke-DesktopNavigation "OpenAI Workspace"
        $restored = Wait-NativePresentation $initial "route restoration" -MatchGeometry
        $returnedToOpenAI = $true
        Assert-SessionContinuity $baselineSession @(Get-NativeSessionEvidence $restored) "route restoration"
        if (-not [CodeMCPWebViewAcceptance]::MoveWindow(
            $handle, $rect.Left, $rect.Top,
            $width - 120, $height - 100,
            $true
        )) { throw "Windows failed to resize Desktop owner window." }
        $resized = Wait-NativePresentation $initial "owner window resize"
        Assert-SessionContinuity $baselineSession @(Get-NativeSessionEvidence $resized) "owner window resize"
        foreach ($pane in @($initial.panes | Where-Object { $_.layer -eq "native" })) {
            $current = @($resized.panes | Where-Object {
                $_.native_window_handle -eq $pane.native_window_handle
            })
            if ($current.Count -ne 1 -or
                [math]::Abs($current[0].width - $pane.width) -lt 10 -or
                [math]::Abs($current[0].height - $pane.height) -lt 10) {
                throw "Native WebView2 rectangle did not follow Desktop resize."
            }
        }
        Assert-NativeComposerFocus
        Write-Host "WebView2 park/restore, owner resize, composer focus and live document continuity PASS." -ForegroundColor Green
    }
    finally {
        $ownerRestored = [CodeMCPWebViewAcceptance]::MoveWindow(
            $handle, $rect.Left, $rect.Top, $width, $height, $true
        )
        if (-not $returnedToOpenAI) {
            try { Invoke-DesktopNavigation "OpenAI Workspace" } catch {}
        }
        if ($wasMaximized) {
            [void][CodeMCPWebViewAcceptance]::ShowWindow($handle, 3)
            Start-Sleep -Milliseconds 850
        }
        $expectedRect = if ($wasMaximized) { $originalRect } else { $rect }
        $actualRect = New-Object CodeMCPWebViewAcceptance+RECT
        if (-not $ownerRestored -or
            ($wasMaximized -and -not [CodeMCPWebViewAcceptance]::IsZoomed($handle)) -or
            -not [CodeMCPWebViewAcceptance]::GetWindowRect($handle, [ref]$actualRect) -or
            $actualRect.Left -ne $expectedRect.Left -or
            $actualRect.Top -ne $expectedRect.Top -or
            $actualRect.Right -ne $expectedRect.Right -or
            $actualRect.Bottom -ne $expectedRect.Bottom) {
            throw "Could not restore the original Desktop owner window geometry."
        }
        $final = Wait-NativePresentation $originalInitial "final window restoration" -MatchGeometry
        if ($baselineSession) {
            Assert-SessionContinuity $baselineSession @(Get-NativeSessionEvidence $final) "final restoration"
        }
        $final | ConvertTo-Json -Depth 5
    }
}

$baseline = Get-WebViewGeometrySnapshot
$baseline | ConvertTo-Json -Depth 5
if ($SnapshotOnly) {
    if (-not $baseline.active_child_possible) {
        Write-Warning "Only $($baseline.presented_native_count) native WebView2 surface(s) are presented ($($baseline.native_count) attached). Start a signed-in primary AND an active child agent before acceptance."
        exit 2
    }
    exit 0
}

if (-not $baseline.active_child_possible) {
    throw "Need a primary and active managed-agent WebView2 before acceptance."
}

if ($AutoSmoke) {
    Invoke-AutoSmoke $baseline
    exit 0
}

Read-Acceptance "Signed-in session preflight" "Confirm primary and child are both signed in and responsive; no browser reload." | Out-Null
Read-Acceptance "Park/restore" "Navigate to another Desktop route and back. Confirm primary and child restore without losing their session." | Out-Null
Read-Acceptance "Resize" "Resize Desktop window and child splitter. Confirm both native panes fill expected bounds." | Out-Null
Read-Acceptance "Composer focus" "Focus the primary and child composer in turn. Verify focus and caret stay within the expected WebView." | Out-Null
Read-Acceptance "Session liveness" "Return to existing primary and child conversations without recreating the agents; verify content remains responsive." | Out-Null
Write-Host "Manual WebView2 acceptance completed. Attach this console transcript and the local diagnostics export to the phase evidence." -ForegroundColor Green
