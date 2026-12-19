"""Tauri shell backend for Nexi Launcher.

The web interface and the Python backend stay as they are; this package only
replaces the pywebview shell with a Tauri window. Run it as
``python -m nexi.tauri``; Tauri starts it as a child process and talks to it
over stdin/stdout JSON lines.
"""
