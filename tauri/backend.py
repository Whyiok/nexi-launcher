"""Frozen-backend entry point for the Tauri shell.

PyInstaller builds this file into ``nexi-backend.exe``; it is exactly the
``python -m nexi.tauri`` backend (see ``nexi/tauri/main.py``).
"""

import sys

from nexi.tauri.main import main

if __name__ == "__main__":
    sys.exit(main())
