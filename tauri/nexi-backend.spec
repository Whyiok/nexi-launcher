# -*- mode: python ; coding: utf-8 -*-
#
# PyInstaller folder build of the Python backend for the Tauri shell.
# tauri/build.ps1 copies the result next to nexi-launcher.exe as backend\.
#
# Same data files and optional Rust accelerators as build\Nexi App.spec; the
# window/webview part (pywebview, pythonnet) is not needed any more.

from PyInstaller.utils.hooks import collect_submodules

import os

ddgs_modules = collect_submodules('ddgs.engines') + ['ddgs.ddgs']

_native_ext = os.path.join(SPECPATH, '..', 'nexi', 'nexi_native.pyd')
binaries = [(_native_ext, 'nexi')] if os.path.isfile(_native_ext) else []

a = Analysis(
    ['backend.py'],
    pathex=['..'],
    binaries=binaries,
    datas=[('../webui', 'webui'), ('../builtin_plugins', 'builtin_plugins'),
           ('../assets/optional_plugins', 'assets/optional_plugins')],
    hiddenimports=ddgs_modules + ['nexi.tauri', 'nexi.tauri.main'],
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=['webview', 'clr', 'pythonnet'],
    noarchive=False,
    optimize=0,
)
pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name='nexi-backend',
    icon='../assets/nexi.ico',
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=False,
    console=False,
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
)

coll = COLLECT(
    exe,
    a.binaries,
    a.datas,
    strip=False,
    upx=False,
    upx_exclude=[],
    name='nexi-backend',
)
