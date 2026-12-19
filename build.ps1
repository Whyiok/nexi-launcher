# Build the Windows executables.
# Usage:  .\build.ps1
#
# Produces two builds of the same launcher:
#   _dist\NEXI-Portable.exe              single-file build for the portable download
#   _dist\NEXILauncher\NEXILauncher.exe  folder build used by the installer
#   _dist\NEXILauncher.zip               the folder build, updates installed copies
#
# If a code-signing certificate is configured (see sign.ps1), both executables
# are signed before packaging.
$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot

# Optional Rust accelerators (nexi/nexi_native.pyd). Skipped when the toolchain
# is missing; the launcher then uses the Python fallbacks.
if (Get-Command cargo -ErrorAction SilentlyContinue) {
    & "$PSScriptRoot\native\build.ps1"
} else {
    Write-Host "cargo not found: building without the native accelerators."
}

python -m PyInstaller "build/Nexi Launcher.spec" `
    --distpath _dist --workpath _build_tmp --noconfirm
if ($LASTEXITCODE -ne 0) { throw "PyInstaller failed with exit code $LASTEXITCODE" }

python -m PyInstaller "build/Nexi App.spec" `
    --distpath _dist --workpath _build_tmp --noconfirm
if ($LASTEXITCODE -ne 0) { throw "PyInstaller (folder build) failed with exit code $LASTEXITCODE" }

& "$PSScriptRoot\sign.ps1" -Path @(
    "$PSScriptRoot\_dist\NEXI-Portable.exe",
    "$PSScriptRoot\_dist\NEXILauncher\NEXILauncher.exe"
)

Copy-Item "_dist/NEXI-Portable.exe" "NEXI-Portable.exe" -Force

# Local entry point: a tiny native stub that runs the current sources without
# unpacking the whole bundle on every start. Falls back to the portable build
# when no C compiler is available.
$gcc = Get-Command gcc -ErrorAction SilentlyContinue
if (-not $gcc) {
    $winlibs = Get-ChildItem (Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Packages') `
        -Directory -Filter 'BrechtSanders.WinLibs*' -ErrorAction SilentlyContinue |
        ForEach-Object { Join-Path $_.FullName 'mingw64\bin' } |
        Where-Object { Test-Path (Join-Path $_ 'gcc.exe') } |
        Select-Object -First 1
    if ($winlibs) {
        $env:PATH = "$winlibs;$env:PATH"
        $gcc = Get-Command gcc -ErrorAction SilentlyContinue
    }
}
if ($gcc -and (Test-Path "$PSScriptRoot\native\launcher_stub.c")) {
    & gcc -O2 -s -mwindows -municode -o "$PSScriptRoot\nexi-launcher.exe" `
        "$PSScriptRoot\native\launcher_stub.c"
    if ($LASTEXITCODE -ne 0) { throw "gcc (launcher stub) failed with exit code $LASTEXITCODE" }
} else {
    Copy-Item "_dist/NEXI-Portable.exe" "nexi-launcher.exe" -Force
}

$zip = "$PSScriptRoot\_dist\NEXILauncher.zip"
if (Test-Path $zip) { Remove-Item $zip -Force }
Compress-Archive -Path "$PSScriptRoot\_dist\NEXILauncher\*" `
    -DestinationPath $zip -CompressionLevel Optimal

Write-Host "Built: $PSScriptRoot\NEXI-Portable.exe"
Write-Host "Built: $PSScriptRoot\nexi-launcher.exe"
Write-Host "Built: $PSScriptRoot\_dist\NEXILauncher\NEXILauncher.exe"
Write-Host "Built: $zip"
