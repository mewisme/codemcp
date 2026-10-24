$ErrorActionPreference = "Stop"
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "../..")).Path

$forwardedArgs = @($args)
$hasConfigDir = $false
foreach ($arg in $forwardedArgs) {
    if ($arg -eq "--config-dir" -or $arg.StartsWith("--config-dir=")) {
        $hasConfigDir = $true
        break
    }
}

$setCache = $false
if ([string]::IsNullOrWhiteSpace($env:GOCACHE)) {
    if (-not [string]::IsNullOrWhiteSpace($env:CM_GOCACHE)) {
        $cachePath = $env:CM_GOCACHE
        $setCache = $true
    } elseif (-not $hasConfigDir) {
        $configRoot = if ([string]::IsNullOrWhiteSpace($env:CM_CONFIG_DIR)) {
            Join-Path $HOME ".cm"
        } else {
            $env:CM_CONFIG_DIR
        }
        $cachePath = Join-Path $configRoot "runtime/cache/go-build"
        $setCache = $true
    }
    if ($setCache) {
        if (-not [System.IO.Path]::IsPathRooted($cachePath)) {
            $cachePath = Join-Path $repoRoot $cachePath
        }
        $env:GOCACHE = [System.IO.Path]::GetFullPath($cachePath)
    }
}

Push-Location $repoRoot
try {
    & pnpm --dir desktop build:embedded
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

    & go run . @forwardedArgs
    exit $LASTEXITCODE
} finally {
    Pop-Location
    if ($setCache) { Remove-Item Env:GOCACHE -ErrorAction SilentlyContinue }
}
