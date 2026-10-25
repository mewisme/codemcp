$ErrorActionPreference = "Stop"
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "../..")).Path

$forwardedArgs = @($args)
$setCache = $false
if ([string]::IsNullOrWhiteSpace($env:GOCACHE) -and -not [string]::IsNullOrWhiteSpace($env:CM_GOCACHE)) {
    $cachePath = $env:CM_GOCACHE
    $setCache = $true
    if (-not [System.IO.Path]::IsPathRooted($cachePath)) {
        $cachePath = Join-Path $repoRoot $cachePath
    }
    $env:GOCACHE = [System.IO.Path]::GetFullPath($cachePath)
}

Push-Location $repoRoot
try {
    if ($env:EMBED -in @("1", "true", "yes")) {
        & pnpm --dir desktop build:embedded
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    }

    & go run . @forwardedArgs
    exit $LASTEXITCODE
} finally {
    Pop-Location
    if ($setCache) { Remove-Item Env:GOCACHE -ErrorAction SilentlyContinue }
}
