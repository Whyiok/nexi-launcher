# Build the Tauri shell and its Python backend.
# Usage:  .\tauri\build.ps1 [-ShellOnly]
#
# Requires: Rust (rustup; GNU or MSVC toolchain) and, unless -ShellOnly, the
# same Python environment used by ..\build.ps1.
#
# Output:
#   tauri\target\release\nexi-launcher.exe   the Tauri window
#   tauri\target\release\backend\...         the frozen Python backend
#   _dist\tauri\NexiLauncher\                both, ready to run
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
$ErrorActionPreference = "Stop"
if ($code -ne 0) { throw "cargo build failed with exit code $code" }

$release = Join-Path $here "target\release"
$out = Join-Path $root "_dist\tauri\NexiLauncher"
New-Item -ItemType Directory -Force $out | Out-Null
Copy-Item (Join-Path $release "nexi-launcher.exe") $out -Force

if (-not $ShellOnly) {
    python -m PyInstaller "nexi-backend.spec" `
        --distpath "$here\_dist" --workpath "$here\_work" --noconfirm
    if ($LASTEXITCODE -ne 0) { throw "PyInstaller failed with exit code $LASTEXITCODE" }
    $backend = Join-Path $out "backend"
    if (Test-Path $backend) { Remove-Item $backend -Recurse -Force }
    Copy-Item (Join-Path $here "_dist\nexi-backend") $backend -Recurse -Force
}

& "$root\sign.ps1" -Path @((Join-Path $out "nexi-launcher.exe"))

Write-Host "Built: $out\nexi-launcher.exe"
if (-not $ShellOnly) { Write-Host "Built: $out\backend\nexi-backend.exe" }
