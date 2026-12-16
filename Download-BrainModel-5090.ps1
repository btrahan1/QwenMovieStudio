# Run this ON the RTX 5090 laptop to download the brain model directly from HuggingFace.
# PowerShell:  irm https://raw.githubusercontent.com/btrahan1/QwenMovieStudio/main/Download-BrainModel-5090.ps1 | iex
# Or just copy-paste the block below.

$ErrorActionPreference = "Stop"
$dst = "C:\Projects\5090Laptop\models"
New-Item -ItemType Directory -Force -Path $dst | Out-Null
$url = "https://huggingface.co/unsloth/Qwen3-30B-A3B-Instruct-2507-GGUF/resolve/main/Qwen3-30B-A3B-Instruct-2507-UD-Q2_K_XL.gguf"
$out = Join-Path $dst "Qwen3-30B-A3B-Instruct-2507-UD-Q2_K_XL.gguf"

if (Test-Path $out) {
    $gb = [math]::Round((Get-Item $out).Length / 1GB, 2)
    Write-Host "Already exists: $out ($gb GB)" -ForegroundColor Green
    exit 0
}

Write-Host "Downloading Qwen3-30B-A3B-Instruct-2507-UD-Q2_K_XL.gguf (~11.8 GB)..." -ForegroundColor Cyan
$ProgressPreference = "SilentlyContinue"
Invoke-WebRequest -Uri $url -OutFile "$out.part" -UseBasicParsing
Move-Item "$out.part" $out -Force
$gb = [math]::Round((Get-Item $out).Length / 1GB, 2)
Write-Host "Done: $out ($gb GB)" -ForegroundColor Green