@echo off
rem Nexi Launcher in developer mode: F12 opens the WebView2 DevTools,
rem and CDP is available at http://127.0.0.1:9222 for scripted debugging.
set "MC_LAUNCHER_DEBUG=1"
set "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9222"
cd /d "%~dp0"
python launcher.py
