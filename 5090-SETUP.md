# Bart's AI Studio — RTX 5090 Laptop Quick-Start Guide

Step-by-step commands to get **Qwen4 35B-A3B (`llama-server` CUDA)**, **QwenStudio**, and **ComfyUI (CUDA 12.8)** screaming on the **MSI Stealth A18 AI+ (RTX 5090 24 GB GDDR7)**.

---

## 1. Install Dev Tools & Clone All Studio Repos (One-Shot)

Run in PowerShell:

```powershell
irm https://raw.githubusercontent.com/btrahan1/QwenMovieStudio/main/Bootstrap-5090.ps1 | iex
```

Open a **fresh PowerShell window** after this finishes so `git`, `node`, `python`, `dotnet`, and `ffmpeg` are on `PATH`.

---

## 2. Download Windows CUDA `llama.cpp` (for RTX 5090)

> Do **NOT** copy the EVO-X2's AMD/Vulkan `llama-server.exe`. Grab the official NVIDIA CUDA Windows release!

Option A — **Browser:**
1. Open https://github.com/ggml-org/llama.cpp/releases/latest
2. Download BOTH:
   - `llama-bXXXX-bin-win-cuda-12.4-x64.zip`
   - `cudart-llama-bin-win-cuda-12.4-x64.zip`
3. Extract both into `C:\Projects\5090Laptop\llama.cpp\`.

Option B — **Auto-Download via PowerShell:**
```powershell
$dst = "C:\Projects\5090Laptop\llama.cpp"
New-Item -ItemType Directory -Force -Path $dst | Out-Null
$rel = Invoke-RestMethod "https://api.github.com/repos/ggml-org/llama.cpp/releases/latest"
$zips = $rel.assets | Where-Object { $_.name -match "^(llama-.*-bin-win-cuda-12\.4-x64|cudart-llama-bin-win-cuda-12\.4-x64)\.zip$" }
foreach ($z in $zips) {
    $out = Join-Path $env:TEMP $z.name
    Write-Host "Downloading $($z.name)..." -ForegroundColor Cyan
    Invoke-WebRequest -Uri $z.browser_download_url -OutFile $out
    Expand-Archive -Path $out -DestinationPath $dst -Force
}
Write-Host "Done! Extracted to $dst" -ForegroundColor Green
```

---

## 3. Start Local Qwen4 35B-A3B on the RTX 5090

Make sure your copied GGUF model is in `C:\Projects\5090Laptop\models\` (or pass `-ModelsDir "C:\path\to\your\models"`):

### Option A — Using `Qwen4-35B-A3B-UD-Q4_K_XL` (~22.5 GB, copied from EVO-X2)
Parks 6 MoE expert layers in system RAM so 256K KV cache fits cleanly in 24 GB VRAM:
```powershell
Set-Location C:\Projects\5090Laptop
.\Start-Llama5090.ps1 -Mode MaxQuality
```

### Option B — Using `Qwen4-35B-A3B-IQ4_XS` (~18.5 GB, 100% pure GDDR7 VRAM!)
```powershell
Set-Location C:\Projects\5090Laptop
.\Start-Llama5090.ps1 -Mode Fast256K
```

*(Expect ~150–250+ tok/s on the 5090!)*

---

## 4. Launch QwenStudio & Test Coding Speed!

In a second PowerShell window:
```powershell
dotnet run -c Release --project C:\Projects\QwenStudio\src\QwenStudio\QwenStudio.csproj
```
Point QwenStudio at `http://127.0.0.1:8081/v1` (`qwen4-35b-a3b`) and watch it fly!

---

## 5. Set Up ComfyUI on RTX 5090 (Blackwell CUDA 12.8!)

> **Important:** RTX 5090 (Blackwell `sm_120`) requires PyTorch **`cu128`**!

```powershell
Set-Location C:\Projects\ComfyUI
python -m venv venv
.\venv\Scripts\pip.exe install --upgrade pip
.\venv\Scripts\pip.exe install torch torchvision torchaudio --index-url https://download.pytorch.org/whl/cu128
.\venv\Scripts\pip.exe install -r requirements.txt
```

Then start ComfyUI:
```powershell
C:\Projects\5090Laptop\Start-ComfyUI-CUDA.ps1
```

---

## 6. Bonus: Seamless Mouse + Clipboard Between EVO-X2 & 5090

Install Microsoft PowerToys on both PCs:
```powershell
winget install -e --id Microsoft.PowerToys --accept-package-agreements --accept-source-agreements
```
Open **PowerToys → Mouse Without Borders** → Enable → pair both PCs!

*(Also rename the new PC in `Settings → System → About → Rename this PC` to **`MSI-5090`** so it's distinct from your other MSI laptop on the LAN.)*
