# -*- mode: python ; coding: utf-8 -*-

# ddgs discovers its backends at runtime with pkgutil/importlib, which
# PyInstaller cannot see, so the engine modules are collected explicitly.
from PyInstaller.utils.hooks import collect_submodules

import os

ddgs_modules = collect_submodules('ddgs.engines') + ['ddgs.ddgs']

# The Rust accelerators are optional: build them with native/build.ps1. Without
# the extension the launcher falls back to Pillow and hashlib.
_native_ext = os.path.join(SPECPATH, '..', 'nexi', 'nexi_native.pyd')
binaries = [(_native_ext, 'nexi')] if os.path.isfile(_native_ext) else []


a = Analysis(
    ['../launcher.py'],
    pathex=['..'],
    binaries=binaries,
    datas=[('../webui', 'webui'), ('../builtin_plugins', 'builtin_plugins'),
           ('../assets/optional_plugins', 'assets/optional_plugins')],
    hiddenimports=ddgs_modules,
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=[],
    noarchive=False,
    optimize=0,
)
pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    a.binaries,
    a.datas,
    [],
    name='Nexi-Portable',
    icon='../assets/nexi.ico',
    version='../assets/version_info.txt',
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    # UPX-packed executables are the single biggest trigger for antivirus
    # false positives: packed bootloaders look like malware heuristics. The
    # exe is larger without it but flags much less often.
    upx=False,
    upx_exclude=[],
    runtime_tmpdir=None,
    console=False,
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
)
