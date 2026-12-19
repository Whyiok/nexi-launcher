# -*- mode: python ; coding: utf-8 -*-
#
# Folder build used by the installer and published as NEXILauncher.zip. The
# executable is a plain PyInstaller onedir bootloader and loads its runtime
# files from _internal next to it, so it is never unpacked into %TEMP% and
# behaves like an ordinary installed program for antivirus products.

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
    [],
    exclude_binaries=True,
    name='NEXILauncher',
    icon='../assets/nexi.ico',
    version='../assets/version_info_app.txt',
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
    name='NEXILauncher',
)
