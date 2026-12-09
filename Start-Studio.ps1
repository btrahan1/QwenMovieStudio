# QwenMovieStudio launcher.
# Builds the studio (if needed), starts the local server and opens the browser.
# Usage:  powershell -ExecutionPolicy Bypass -File Start-Studio.ps1

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $root

$port = 4000
$url = "http://localhost:$port/"

# Build once so the server can serve dist/ (skip if dist is newer than sources).
$needBuild = $true
if (Test-Path (Join-Path $root 'dist\index.html')) {
    $distTime = (Get-Item (Join-Path $root 'dist\index.html')).LastWriteTime
    $srcTime = Get-ChildItem -Path (Join-Path $root 'src'), (Join-Path $root 'index.html') -Recurse -File |
        Sort-Object LastWriteTime -Descending | Select-Object -First 1
    if ($srcTime -and $distTime -gt $srcTime.LastWriteTime) {
        $needBuild = $false
    }
}
if ($needBuild) {
    Write-Host 'Building studio (npm run build)...' -ForegroundColor Cyan
    npm run build
    if ($LASTEXITCODE -ne 0) {
        Write-Host 'Build failed. Fix the errors above, then run this script again.' -ForegroundColor Red
        exit 1
    }
}

Write-Host "Starting QwenMovieStudio server on $url ..." -ForegroundColor Cyan
Start-Process $url

npm run server