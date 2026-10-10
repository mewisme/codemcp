# Independent Windows-only native compositor feasibility probe.
# Usage: powershell.exe -NoProfile -STA -File native-overlay-layering-probe.ps1 -ReportPath <path>
# Does not modify the Desktop process, WebView profile, runtime or approval state.
param([string]$ReportPath = "$env:TEMP\\codemcp-native-overlay-probe.json")
$ErrorActionPreference = 'Stop'
Add-Type -ReferencedAssemblies @('System.Windows.Forms','System.Drawing') -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Forms;

public class OverlayWindowProbe {
    [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
    [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
    [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(POINT point);
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr hWnd, uint flag);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr hWnd, StringBuilder cls, int length);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll", EntryPoint="GetWindowLongPtr")] static extern IntPtr GetWindowLongPtr64(IntPtr hwnd, int index);
    [DllImport("user32.dll", EntryPoint="SetWindowLongPtr")] static extern IntPtr SetWindowLongPtr64(IntPtr hwnd, int index, IntPtr value);
    [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr hwnd, IntPtr behind, int x, int y, int cx, int cy, uint flags);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr hwnd, EnumWindowsProc callback, IntPtr param);
    delegate bool EnumWindowsProc(IntPtr hwnd, IntPtr param);
    const uint GA_ROOT = 2;
    const int GWL_EXSTYLE = -20;
    const long WS_EX_TRANSPARENT = 0x20;
    const uint SWP_REFRESH = 0x0027;
    sealed class Owner : IWin32Window { public IntPtr Handle { get; set; } }
    static string ClassName(IntPtr h) {
       var sb = new StringBuilder(256);
       GetClassName(h,sb,sb.Capacity);
       return sb.ToString();
    }
    static string Hit(POINT p) {
       IntPtr h=WindowFromPoint(p);
       return h.ToInt64().ToString() + ":" + ClassName(h) + ":root=" + GetAncestor(h,GA_ROOT).ToInt64();
    }
    static string Children(IntPtr hwnd) {
       var nodes = new List<string>();
       EnumChildWindows(hwnd,(child,param)=> {
           if(IsWindowVisible(child)) {
             RECT r;
             if(GetWindowRect(child,out r) && r.Right>r.Left && r.Bottom>r.Top)
                nodes.Add(ClassName(child) + ":" + child.ToInt64() + ":" + r.Left + ","+r.Top+","+r.Right+","+r.Bottom);
           }
           return true;
       },IntPtr.Zero);
       return string.Join("|",nodes.ToArray());
    }
    public static string Run(long ownerHandle) {
        IntPtr hwnd = new IntPtr(ownerHandle);
        RECT bounds;
        if(!GetWindowRect(hwnd,out bounds) || bounds.Right-bounds.Left<220 || bounds.Bottom-bounds.Top<180)
            throw new Exception("Desktop window is unavailable or minimized");
        var p=new POINT {X=bounds.Left+100,Y=bounds.Top+110};
        var childPoint=new POINT {X=bounds.Left+250,Y=bounds.Top+390};
        string before=Hit(p);
        string childBefore=Hit(childPoint);
        long foregroundBefore=GetForegroundWindow().ToInt64();
        string children=Children(hwnd);
        using(var overlay=new Form()) {
            overlay.FormBorderStyle=FormBorderStyle.None;
            overlay.ShowInTaskbar=false;
            overlay.StartPosition=FormStartPosition.Manual;
            overlay.BackColor=Color.FromArgb(32,160,240);
            overlay.Opacity=0.75;
            overlay.Bounds=new Rectangle(p.X-35,p.Y-30,380,440);
            overlay.TopMost=false;
            overlay.Show(new Owner {Handle=hwnd});
            Application.DoEvents();
            System.Threading.Thread.Sleep(180);
            Application.DoEvents();
            string above=Hit(p);
            // An owned popup should be above the WebView2 window while not being OS-global topmost.
            bool ownedAbove = WindowFromPoint(p)==overlay.Handle;
            bool overChild = WindowFromPoint(childPoint)==overlay.Handle;
            long foregroundDuring=GetForegroundWindow().ToInt64();
            var originalStyle=GetWindowLongPtr64(overlay.Handle,GWL_EXSTYLE);
            SetWindowLongPtr64(overlay.Handle,GWL_EXSTYLE,new IntPtr(originalStyle.ToInt64()|WS_EX_TRANSPARENT));
            SetWindowPos(overlay.Handle,IntPtr.Zero,0,0,0,0,SWP_REFRESH);
            Application.DoEvents();
            string transparentHit=Hit(p);
            string childTransparentHit=Hit(childPoint);
            bool clickThrough=WindowFromPoint(p)!=overlay.Handle && WindowFromPoint(childPoint)!=overlay.Handle;
            SetWindowLongPtr64(overlay.Handle,GWL_EXSTYLE,originalStyle);
            SetWindowPos(overlay.Handle,IntPtr.Zero,0,0,0,0,SWP_REFRESH);
            long overlayId=overlay.Handle.ToInt64();
            overlay.Close();
            Application.DoEvents();
            System.Threading.Thread.Sleep(80);
            string after=Hit(p);
            string childAfter=Hit(childPoint);
            long foregroundAfter=GetForegroundWindow().ToInt64();
            return "{\"main\":"+ownerHandle+
                ",\"probe\":"+overlayId+
                ",\"owner_bounds\":\""+bounds.Left+","+bounds.Top+","+bounds.Right+","+bounds.Bottom+
                "\",\"point\":\""+p.X+","+p.Y+
                "\",\"hit_before\":\""+before+
                "\",\"hit_during\":\""+above+
                "\",\"hit_after\":\""+after+
                "\",\"child_hit_before\":\""+childBefore+
                "\",\"child_hit_after\":\""+childAfter+
                "\",\"transparent_hit\":\""+transparentHit+
                "\",\"child_transparent_hit\":\""+childTransparentHit+
                "\",\"owned_above\":"+(ownedAbove?"true":"false")+
                ",\"over_child\":"+(overChild?"true":"false")+
                ",\"click_through\":"+(clickThrough?"true":"false")+
                ",\"foreground_before\":"+foregroundBefore+
                ",\"foreground_during\":"+foregroundDuring+
                ",\"foreground_after\":"+foregroundAfter+
                ",\"children\":\""+children.Replace("\\","\\\\").Replace("\"","\\\"")+"\"}";
        }
    }
}
'@
$process = Get-Process -Name 'codemcp-desktop' -ErrorAction Stop | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
if (!$process) { throw 'No visible codemcp-desktop main window for native proof' }
$result = [OverlayWindowProbe]::Run([long]$process.MainWindowHandle)
[System.IO.File]::WriteAllText($ReportPath, $result)
Write-Output $result
$proof = $result | ConvertFrom-Json
if (!$proof.owned_above -or !$proof.over_child -or !$proof.click_through -or
    $proof.foreground_before -ne $proof.foreground_after -or
    $proof.foreground_during -ne $proof.probe -or
    !$proof.child_hit_before.Contains('Chrome_RenderWidgetHostHWND') -or
    !$proof.children.Contains('WRY_WEBVIEW') -or
    $proof.hit_before -ne $proof.hit_after -or
    $proof.child_hit_before -ne $proof.child_hit_after -or
    $proof.transparent_hit -ne $proof.hit_before -or
    $proof.child_transparent_hit -ne $proof.child_hit_before) {
    throw 'Windows native compositor layering/click-through proof failed; see report'
}
