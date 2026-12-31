# Build the Tauri shell and its Rust backend, then assemble a complete
# distributable folder.
# Usage:  .\tauri\build.ps1 [-ShellOnly]
#
# Requires: Rust (rustup; GNU or MSVC toolchain).
#
# Output:
#   tauri\target\release\nexi-launcher.exe    the Tauri window
#   backend\target\release\nexi-backend.exe   the Rust sidecar
#   _dist\tauri\NexiLauncher\                 shell + backend + runtime files
#   _dist\tauri\NexiLauncher.zip              the same folder, zipped
#   _dist\tauri\SHA256SUMS.txt                checksums of the release files
param(
    [switch]$ShellOnly
)
$ErrorActionPreference = "Stop"
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$root = Split-Path -Parent $here
Set-Location $here

$cargoBin = Join-Path $env:USERPROFILE ".cargo\bin"
if (Test-Path (Join-Path $cargoBin "cargo.exe")) {
    $env:PATH = "$cargoBin;$env:PATH"
}
if (-not (Get-Command cargo -ErrorAction SilentlyContinue)) {
    throw "cargo was not found. Install Rust: winget install Rustlang.Rustup"
}

# cargo reports progress on stderr, which Windows PowerShell treats as a
# terminating error while the preference is "Stop".
$ErrorActionPreference = "Continue"
cargo build --release
$code = $LASTEXITCODE
if ($code -eq 0 -and -not $ShellOnly) {
    Push-Location (Join-Path $root "backend")
    cargo build --release
    $code = $LASTEXITCODE
    Pop-Location
}
$ErrorActionPreference = "Stop"
if ($code -ne 0) { throw "cargo build failed with exit code $code" }

$release = Join-Path $here "target\release"
$out = Join-Path $root "_dist\tauri\NexiLauncher"
New-Item -ItemType Directory -Force $out | Out-Null
Copy-Item (Join-Path $release "nexi-launcher.exe") $out -Force
$webview2 = Join-Path $release "WebView2Loader.dll"
if (Test-Path $webview2) {
    Copy-Item $webview2 $out -Force
}

if (-not $ShellOnly) {
    $backend = Join-Path $out "backend"
    if (Test-Path $backend) { Remove-Item $backend -Recurse -Force }
    New-Item -ItemType Directory -Force $backend | Out-Null
    Copy-Item (Join-Path $root "backend\target\release\nexi-backend.exe") $backend -Force
    # Python plugins are hosted by this script (see backend\src\plugin_host.rs).
    Copy-Item (Join-Path $root "backend\plugin_host.py") $backend -Force

    # Embeddable CPython runtime: backend\python\python.exe runs plugin_host.py
    # even on PCs without Python installed. The archive is cached in
    # _build_tmp so rebuilds do not download it again.
    $embedVersion = "3.14.6"
    $embedDir = Join-Path $backend "python"
    $embedZip = Join-Path $root "_build_tmp\python-$embedVersion-embed-amd64.zip"
    if ($env:NEXI_EMBED_PYTHON_ZIP) {
        $embedZip = $env:NEXI_EMBED_PYTHON_ZIP
    }
    if (-not (Test-Path $embedZip)) {
        New-Item -ItemType Directory -Force (Split-Path -Parent $embedZip) | Out-Null
        $embedUrl = "https://www.python.org/ftp/python/$embedVersion/python-$embedVersion-embed-amd64.zip"
        Write-Host "Downloading embeddable Python: $embedUrl"
        try {
            Invoke-WebRequest -Uri $embedUrl -OutFile $embedZip -UseBasicParsing -TimeoutSec 180
        } catch {
            throw "Could not download the embeddable Python runtime ($embedUrl): $($_.Exception.Message). Put the zip at $embedZip or set NEXI_EMBED_PYTHON_ZIP."
        }
    }
    if (Test-Path $embedDir) { Remove-Item $embedDir -Recurse -Force }
    Expand-Archive -Path $embedZip -DestinationPath $embedDir -Force

    # Runtime files the backend and the Python plugin host read from the
    # install root: webui/ is served by the shell and nexi/ is the Python
    # package behind plugin_host.py. Built-in plugins are embedded in
    # nexi-backend.exe (nexi/builtin_plugins.zip) and in the nexi package, not
    # shipped as a loose folder.
    foreach ($folder in @("webui", "nexi")) {
        $target = Join-Path $out $folder
        if (Test-Path $target) { Remove-Item $target -Recurse -Force }
        Copy-Item (Join-Path $root $folder) $target -Recurse -Force
    }
    # Only runtime assets ship in the distribution; brand/ design sources stay
    # out of the release archive.
    $targetAssets = Join-Path $out "assets"
    if (Test-Path $targetAssets) { Remove-Item $targetAssets -Recurse -Force }
    New-Item -ItemType Directory -Force $targetAssets | Out-Null
    if (Test-Path (Join-Path $root "assets\optional_plugins")) {
        Copy-Item (Join-Path $root "assets\optional_plugins") (Join-Path $targetAssets "optional_plugins") -Recurse -Force
    }
    Copy-Item (Join-Path $root "assets\nexi.ico") $targetAssets -Force
    # __pycache__ folders are machine-specific and not part of a release.
    Get-ChildItem $out -Recurse -Directory -Filter "__pycache__" -ErrorAction SilentlyContinue |
        Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
    Get-ChildItem $out -Recurse -File -Include "*.pyc", "*.pyo" -ErrorAction SilentlyContinue |
        Remove-Item -Force -ErrorAction SilentlyContinue
    Copy-Item (Join-Path $root "LICENSE") $out -Force
}

$signTargets = @((Join-Path $out "nexi-launcher.exe"))
if (-not $ShellOnly) {
    $signTargets += (Join-Path $out "backend\nexi-backend.exe")
}
& "$root\sign.ps1" -Path $signTargets

if (-not $ShellOnly) {
    # Zip the folder so installed copies can be updated from the archive.
    $zip = Join-Path $root "_dist\tauri\NexiLauncher.zip"
    if (Test-Path $zip) { Remove-Item $zip -Force }
    Compress-Archive -Path (Join-Path $out "*") -DestinationPath $zip -CompressionLevel Optimal

    $sums = Join-Path $root "_dist\tauri\SHA256SUMS.txt"
    $lines = foreach ($item in @(
            @{ Name = "NexiLauncher\nexi-launcher.exe"; Path = (Join-Path $out "nexi-launcher.exe") },
            @{ Name = "NexiLauncher\backend\nexi-backend.exe"; Path = (Join-Path $out "backend\nexi-backend.exe") },
            @{ Name = "NexiLauncher.zip"; Path = $zip }
        )) {
        "{0}  {1}" -f (Get-FileHash $item.Path -Algorithm SHA256).Hash.ToLowerInvariant(), $item.Name
    }
    Set-Content -Path $sums -Value $lines -Encoding ASCII
}

Write-Host "Built: $out\nexi-launcher.exe"
if (-not $ShellOnly) {
    Write-Host "Built: $out\backend\nexi-backend.exe"
    Write-Host "Built: $out (complete folder)"
    Write-Host "Built: $root\_dist\tauri\NexiLauncher.zip"
    Write-Host "Built: $root\_dist\tauri\SHA256SUMS.txt"
}
