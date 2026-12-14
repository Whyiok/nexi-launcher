# Build the optional Rust accelerators.
#
# Requires the GNU Rust toolchain and a mingw-w64 linker:
#   winget install Rustlang.Rustup
#   rustup default stable-x86_64-pc-windows-gnu
#   winget install BrechtSanders.WinLibs.POSIX.UCRT -e
#
# Produces ..\nexi\nexi_native.pyd, which nexi/native.py picks up at import
# time. The launcher works without it: every helper has a Python fallback.
$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot

$cargoBin = Join-Path $env:USERPROFILE ".cargo\bin"
if (Test-Path (Join-Path $cargoBin "cargo.exe")) {
    $env:PATH = "$cargoBin;$env:PATH"
}

if (-not (Get-Command cargo -ErrorAction SilentlyContinue)) {
    throw "cargo was not found. Install Rust: winget install Rustlang.Rustup"
}
if (-not (Get-Command dlltool -ErrorAction SilentlyContinue)) {
    # winget adds WinLibs to PATH, but shells opened before the install keep
    # the old environment, so look for the package directly.
    $winlibs = Get-ChildItem (Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Packages') `
        -Directory -Filter 'BrechtSanders.WinLibs*' -ErrorAction SilentlyContinue |
        ForEach-Object { Join-Path $_.FullName 'mingw64\bin' } |
        Where-Object { Test-Path (Join-Path $_ 'dlltool.exe') } |
        Select-Object -First 1
    if ($winlibs) { $env:PATH = "$winlibs;$env:PATH" }
}
if (-not (Get-Command dlltool -ErrorAction SilentlyContinue)) {
    throw "dlltool was not found. Install mingw-w64: winget install BrechtSanders.WinLibs.POSIX.UCRT -e"
}

# cargo reports progress on stderr, which Windows PowerShell treats as a
# terminating error while the preference is "Stop".
$ErrorActionPreference = "Continue"
cargo build --release
$code = $LASTEXITCODE
$ErrorActionPreference = "Stop"
if ($code -ne 0) { throw "cargo build failed with exit code $code" }

Copy-Item "target\release\nexi_native.dll" "..\nexi\nexi_native.pyd" -Force
Write-Host "Built: $PSScriptRoot\..\nexi\nexi_native.pyd"
