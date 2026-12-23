# Build the self-contained Windows installer.
# Usage:  .\build_installer.ps1
#
# Builds the Tauri launcher first (see tauri\build.ps1), then packs the folder
# build into a single NEXILauncher-Setup.exe. The setup installs per user, so
# it never needs administrator rights.
$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot

& "$PSScriptRoot\tauri\build.ps1"
if ($LASTEXITCODE -ne 0) { throw "Launcher build failed with exit code $LASTEXITCODE" }
# tauri\build.ps1 changes the current location; come back for the spec paths.
Set-Location $PSScriptRoot

# Absolute sources: the generated spec is written to _installer_tmp, and
# PyInstaller resolves relative --add-data paths against the spec's folder.
$root = $PSScriptRoot

# PyInstaller logs progress to stderr, which Windows PowerShell treats as a
# terminating error while the preference is "Stop".
$ErrorActionPreference = "Continue"
python -m PyInstaller "installer/installer.py" `
    --name "NEXILauncher-Setup" `
    --onefile --windowed --noconfirm --clean `
    --icon "$root\assets\nexi.ico" `
    --version-file "$root\installer\version_info_setup.txt" `
    --specpath _installer_tmp `
    --add-data "$root\_dist\tauri\NexiLauncher;app" `
    --add-data "$root\assets\nexi.ico;." `
    --add-data "$root\webui\star_icon_rounded.png;." `
    --add-data "$root\installer\web;web" `
    --distpath _dist --workpath _installer_tmp
$code = $LASTEXITCODE
$ErrorActionPreference = "Stop"
if ($code -ne 0) { throw "Installer build failed with exit code $code" }

& "$PSScriptRoot\sign.ps1" -Path @("$PSScriptRoot\_dist\NEXILauncher-Setup.exe")

Copy-Item "_dist/NEXILauncher-Setup.exe" "NEXILauncher-Setup.exe" -Force
Write-Host "Built: $PSScriptRoot\NEXILauncher-Setup.exe"
