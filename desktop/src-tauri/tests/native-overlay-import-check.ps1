param([string]$Executable = "$env:TEMP\codemcp-overlay-windows-target\debug\examples\native_overlay_smoke.exe")
$ErrorActionPreference = 'Stop'
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class Imports {
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  public static extern IntPtr LoadLibrary(string path);
  [DllImport("kernel32.dll", CharSet=CharSet.Ansi, SetLastError=true)]
  public static extern IntPtr GetProcAddress(IntPtr dll, string name);
  [DllImport("kernel32.dll")] public static extern bool FreeLibrary(IntPtr dll);
}
'@
$dll = $null
$total = 0
$missing = New-Object Collections.Generic.List[string]
& objdump.exe -p $Executable | ForEach-Object {
   if ($_ -match 'DLL Name:\s+(\S+)') { $dll = $Matches[1]; return }
   if (-not $dll) {return}
   if ($_ -match '^\s+[0-9A-Fa-f]+\s+<none>\s+[0-9A-Fa-f]+\s+([A-Za-z_][\w@?]+)' -or
       $_ -match '^\s+[0-9A-Fa-f]+\s+\d+\s+([A-Za-z_][\w@?]+)') {
      $name = $Matches[1]
      $total++
      $handle = [Imports]::LoadLibrary($dll)
      if ($handle -eq [IntPtr]::Zero) { $missing.Add("$dll!$name (failed DLL load)"); return }
      $address = [Imports]::GetProcAddress($handle, $name)
      if ($address -eq [IntPtr]::Zero) { $missing.Add("$dll!$name") }
      [void][Imports]::FreeLibrary($handle)
   }
}
[pscustomobject]@{Executable=$Executable; Imported=$total; Missing=$missing.ToArray()} | ConvertTo-Json -Depth 4
