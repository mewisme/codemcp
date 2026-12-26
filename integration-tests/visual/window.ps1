# Places the main window whose title contains -Title at exact logical pixels (DPI aware), restored and resizable.
# usage: powershell -File window.ps1 -Title <text> -X <n> -Y <n> -Width <n> -Height <n>   (omit -Title to print screens and DPI)
param([string]$Title = "", [int]$X = 0, [int]$Y = 0, [int]$Width = 0, [int]$Height = 0)
$ErrorActionPreference = "Stop"
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public class Win {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern uint GetDpiForSystem();
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] public static extern bool MoveWindow(IntPtr h, int x, int y, int w, int hh, bool repaint);
  public static IntPtr Find(string part) {
    IntPtr found = IntPtr.Zero;
    EnumWindows((h, l) => { var s = new StringBuilder(512); GetWindowText(h, s, 512); if (IsWindowVisible(h) && s.ToString().Contains(part)) { found = h; return false; } return true; }, IntPtr.Zero);
    return found;
  }
}
'@
[Win]::SetProcessDPIAware() | Out-Null
Add-Type -AssemblyName System.Windows.Forms
if ($Title -eq "") {
  $w = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
  "{0} {1} {2} {3} {4}" -f $w.X, $w.Y, $w.Width, $w.Height, [Win]::GetDpiForSystem()
  exit 0
}
$h = [Win]::Find($Title)
if ($h -eq [IntPtr]::Zero) { Write-Error "no window titled '$Title'"; exit 1 }
[Win]::ShowWindow($h, 9) | Out-Null
if (-not [Win]::MoveWindow($h, $X, $Y, $Width, $Height, $true)) { Write-Error "MoveWindow failed"; exit 1 }
