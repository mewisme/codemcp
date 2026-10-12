# Source-only synchronization used by the Windows Tauri launcher and watcher.
# No dependency manifests, generated output, or build caches are mirrored here.
function Get-DesktopDevConfigFiles {
  # These files resolve src/ as the Desktop Vite root. Unlike package/Cargo
  # manifests they are safe to sync without reinstalling dependencies.
  return @("vite.config.ts", "vite.shared.ts", "tsconfig.json", "tsconfig.app.json", "tsconfig.node.json")
}

function Sync-DesktopSources {
  param(
    [Parameter(Mandatory = $true)][string]$Source,
    [Parameter(Mandatory = $true)][string]$Destination
  )

  foreach ($relativePath in @("src", "src-tauri\src", "public")) {
    $from = Join-Path $Source $relativePath
    $to = Join-Path $Destination $relativePath
    if (-not (Test-Path -LiteralPath $from -PathType Container)) {
      throw "Missing source directory: $from"
    }
    # /MIR also handles deleted and renamed source files. Robocopy exit
    # codes 0..7 are success (including no changes).
    & robocopy.exe $from $to /MIR /NFL /NDL /NJH /NJS /NP /XD node_modules target dist .git /XF *.tsbuildinfo
    if ($LASTEXITCODE -ge 8) {
      throw "Source synchronization failed for $relativePath (robocopy exit $LASTEXITCODE)"
    }
  }

  # A source-root move also changes Vite/TypeScript config outside src/.
  # Copy only on content-identity changes so an unchanged watch tick does not
  # repeatedly restart Vite. Dependency/Cargo manifests remain full-sync only.
  foreach ($relativePath in (Get-DesktopDevConfigFiles)) {
    $from = Join-Path $Source $relativePath
    $to = Join-Path $Destination $relativePath
    if (-not (Test-Path -LiteralPath $from -PathType Leaf)) {
      throw "Missing Desktop development config: $from"
    }
    $sourceFile = Get-Item -LiteralPath $from
    $destinationFile = if (Test-Path -LiteralPath $to -PathType Leaf) { Get-Item -LiteralPath $to } else { $null }
    if ($null -eq $destinationFile -or $sourceFile.Length -ne $destinationFile.Length -or
        $sourceFile.LastWriteTimeUtc.Ticks -ne $destinationFile.LastWriteTimeUtc.Ticks) {
      Copy-Item -LiteralPath $from -Destination $to -Force
    }
  }
}

function Get-DesktopSourceSnapshot {
  param([Parameter(Mandatory = $true)][string]$Source)

  $entries = [System.Collections.Generic.List[string]]::new()
  foreach ($relativePath in @("src", "src-tauri\src", "public")) {
    $folder = Join-Path $Source $relativePath
    if (-not (Test-Path -LiteralPath $folder -PathType Container)) {
      throw "Missing source directory: $folder"
    }
    $files = @(Get-ChildItem -LiteralPath $folder -File -Recurse -ErrorAction Stop)
    if ($files.Count -eq 0) {
      throw "Refusing to watch an empty source directory: $folder"
    }
    foreach ($file in $files) {
      $name = $file.FullName.Substring($folder.Length).TrimStart('\', '/')
      if ($name -match '(^|[\\/])(node_modules|target|dist|\.git)[\\/]' -or
          $file.Name -like "*.tsbuildinfo") {
        continue
      }
      $entries.Add("$relativePath/$name|$($file.Length)|$($file.LastWriteTimeUtc.Ticks)")
    }
  }
  foreach ($relativePath in (Get-DesktopDevConfigFiles)) {
    $filePath = Join-Path $Source $relativePath
    if (-not (Test-Path -LiteralPath $filePath -PathType Leaf)) {
      throw "Missing Desktop development config: $filePath"
    }
    $file = Get-Item -LiteralPath $filePath
    $entries.Add("$relativePath|$($file.Length)|$($file.LastWriteTimeUtc.Ticks)")
  }
  # Compare content identity (path, size and mtime), never scan file contents.
  # Polling works over WSL UNC, where FileSystemWatcher events can be missed.
  return ($entries | Sort-Object -CaseSensitive) -join "`n"
}

function Watch-DesktopSources {
  param(
    [Parameter(Mandatory = $true)][string]$Source,
    [Parameter(Mandatory = $true)][string]$Destination,
    [int]$IntervalMilliseconds = 1000,
    [int]$DebounceMilliseconds = 250
  )

  $snapshot = Get-DesktopSourceSnapshot -Source $Source
  Write-Host "Watching WSL Desktop frontend and Rust sources (poll every $IntervalMilliseconds ms)."
  Write-Host "Edits will sync automatically; Vite HMR and Tauri handle the reload. Stop with Ctrl+C."

  while ($true) {
    Start-Sleep -Milliseconds $IntervalMilliseconds
    $next = Get-DesktopSourceSnapshot -Source $Source
    if ($next -ceq $snapshot) {
      continue
    }

    # Editors often produce several writes or atomic rename operations.
    # Coalesce them before mirroring, then retry on the next poll if copying
    # fails. Never advance the snapshot after a failed synchronization.
    Start-Sleep -Milliseconds $DebounceMilliseconds
    $pending = Get-DesktopSourceSnapshot -Source $Source
    try {
      Sync-DesktopSources -Source $Source -Destination $Destination
      $snapshot = $pending
      Write-Host "Source changes synchronized at $(Get-Date -Format HH:mm:ss)."
    } catch {
      Write-Warning "Windows dev watch sync failed; retrying: $($_.Exception.Message)"
    }
  }
}
