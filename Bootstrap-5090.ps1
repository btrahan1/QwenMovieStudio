# Bart's AI Studio - One-Shot RTX 5090 Laptop Bootstrap
# Copy/paste or run on the new laptop in PowerShell:
#   irm https://raw.githubusercontent.com/btrahan1/QwenMovieStudio/main/Bootstrap-5090.ps1 | iex

param(
    [string]$ProjectsRoot = "C:\Projects",
    [switch]$OpenFirewall
)

Write-Host "=== 1. Installing core dev tools via winget ===" -ForegroundColor Cyan
$pkgs = @(
    "Git.Git",
    "OpenJS.NodeJS.LTS",
    "Python.Python.3.12",
    "Microsoft.DotNet.SDK.9",
    "Gyan.FFmpeg"
)
foreach ($id in $pkgs) {
    Write-Host "Installing $id..." -ForegroundColor Yellow
    winget install -e --id $id --accept-package-agreements --accept-source-agreements
}

# Refresh PATH in this PowerShell window so git/node/python/dotnet work immediately
$env:Path = [System.Environment]::GetEnvironmentVariable("Path", "Machine") + ";" +
            [System.Environment]::GetEnvironmentVariable("Path", "User")

Write-Host "`n=== 2. Cloning Bart's AI Studio repos into $ProjectsRoot ===" -ForegroundColor Cyan
New-Item -ItemType Directory -Force -Path $ProjectsRoot | Out-Null
Set-Location $ProjectsRoot

$repos = @(
    @{ Name = "QwenStudio";       Url = "https://github.com/btrahan1/QwenStudio.git" },
    @{ Name = "QwenMovieStudio";  Url = "https://github.com/btrahan1/QwenMovieStudio.git" },
    @{ Name = "BartFlix";         Url = "https://github.com/btrahan1/BartFlix.git" },
    @{ Name = "3DModelGenerator"; Url = "https://github.com/btrahan1/3DModelGenerator.git" },
    @{ Name = "PartyCast";        Url = "https://github.com/btrahan1/PartyCast.git" },
    @{ Name = "BartZilla";        Url = "https://github.com/btrahan1/BartZilla.git" },
    @{ Name = "ComfyUI";          Url = "https://github.com/comfyanonymous/ComfyUI.git" }
)

foreach ($r in $repos) {
    $target = Join-Path $ProjectsRoot $r.Name
    if (Test-Path $target) {
        Write-Host "Updating $($r.Name)..." -ForegroundColor Yellow
        Push-Location $target
        git pull
        Pop-Location
    } else {
        Write-Host "Cloning $($r.Name)..." -ForegroundColor Cyan
        git clone $r.Url $target
    }
}

if ($OpenFirewall) {
    Write-Host "`n=== 3. Opening Private LAN firewall ports ===" -ForegroundColor Cyan
    $ports = @(3000, 4000, 4100, 4200, 4300, 5477, 8081, 8188)
    foreach ($p in $ports) {
        $ruleName = "BartStudio-LAN-$p"
        if (-not (Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue)) {
            New-NetFirewallRule -DisplayName $ruleName -Direction Inbound -Protocol TCP -LocalPort $p -Profile Private -Action Allow | Out-Null
            Write-Host "  Opened TCP $p (Private)" -ForegroundColor Green
        }
    }
}

Write-Host "`n=== Bootstrap Complete! ===" -ForegroundColor Green
Write-Host "Next steps:" -ForegroundColor White
Write-Host "  1. Open a fresh PowerShell window."
Write-Host "  2. Launch BartZilla on both machines to copy ComfyUI\models, StudioMonitor, and 5090Laptop over LAN."
Write-Host "  3. Install PyTorch CUDA 12.8 (cu128) for RTX 5090 in C:\Projects\ComfyUI\venv."
