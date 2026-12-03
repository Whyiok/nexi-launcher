"""Application entry point: logging, window creation and the pywebview loop."""

import os
import sys
import threading
from pathlib import Path

from . import config
from .api import LauncherApi
from .logging_setup import log, setup_logging
from .protocol import (LinkServer, forward_link, link_uri_from_args,
                       register_protocol)


def webui_path() -> Path:
    """Locate ``webui/index.html`` next to the exe or in the project root."""
    if getattr(sys, "_MEIPASS", None):
        base = Path(sys._MEIPASS)
    else:
        base = Path(__file__).resolve().parent.parent
    return base / "webui" / "index.html"


def enable_gpu_rendering() -> None:
    """Make WebView2 render with the GPU instead of falling back to software.

    WebView2 asks for hardware acceleration on its own, but Chromium silently
    drops to CPU rendering when the video card sits on its blocklist — that is
    what makes the frosted-glass panels and the canvas animations stutter.
    pywebview always passes its own ``AdditionalBrowserArguments`` to the
    WebView2 environment, so the WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS variable
    would be ignored; the properties class is wrapped instead and the GPU flags
    are appended to whatever pywebview (or the user) put there.

    Set MC_LAUNCHER_NO_GPU=1 to keep the stock arguments.
    """
    disabled = os.environ.get("MC_LAUNCHER_NO_GPU", "").lower() in (
        "1", "true", "yes", "on")
    if disabled:
        log.info("main: GPU arguments disabled by MC_LAUNCHER_NO_GPU")
        return
    flags = (
        "--enable-gpu-rasterization "
        "--enable-zero-copy "
        "--ignore-gpu-blocklist "
        "--enable-features=CanvasOopRasterization"
    )
    try:
        from webview.platforms import edgechromium

        base = edgechromium.CoreWebView2CreationProperties

        class GpuCreationProperties(base):
            @property
            def AdditionalBrowserArguments(self):
                return base.AdditionalBrowserArguments.__get__(self)

            @AdditionalBrowserArguments.setter
            def AdditionalBrowserArguments(self, value):
                merged = f"{value or ''} {flags}".strip()
                base.AdditionalBrowserArguments.__set__(self, merged)

        edgechromium.CoreWebView2CreationProperties = GpuCreationProperties
        log.info("main: WebView2 GPU arguments enabled: %s", flags)
    except Exception:
        log.exception("main: could not enable WebView2 GPU arguments")


def _acquire_single_instance():
    """Hold a named mutex so only one launcher runs per Windows session.

    Returns the handle when this process owns the launcher, ``False`` when
    another instance is already running, and ``None`` when the check is not
    available (non-Windows, or disabled with ``MC_LAUNCHER_MULTI=1``).
    """
    if os.name != "nt":
        return None
    if os.environ.get("MC_LAUNCHER_MULTI", "").lower() in (
            "1", "true", "yes", "on"):
        return None
    try:
        import ctypes

        kernel32 = ctypes.windll.kernel32
        handle = kernel32.CreateMutexW(None, False,
                                       "Local\\NexiLauncher.SingleInstance")
        if not handle:
            return None
        if kernel32.GetLastError() == 183:  # ERROR_ALREADY_EXISTS
            kernel32.CloseHandle(handle)
            return False
        return handle
    except Exception:
        log.exception("main: single-instance check failed")
        return None


def main():
    # The downloaded build starts with --nexi-finish-update to swap files
    # after this process exits; it must not open a window or touch settings.
    from .update import finish_update
    if finish_update(sys.argv[1:]):
        return

    # One-time moves of old data must run before the API opens the folders.
    config.migrate_legacy_files()
    config.migrate_legacy_instances()

    setup_logging()
    log.info("main: starting")
    log.info("main: data dir %s (portable=%s)", config.DATA_DIR,
             config.portable_mode())

    singleton = _acquire_single_instance()
    if singleton is False:
        log.warning("main: another launcher instance is already running")
        link_uri = link_uri_from_args(sys.argv[1:])
        if link_uri and forward_link(link_uri):
            log.info("main: nexi link forwarded to the running launcher")
        return
    # The site opens nexi://link?token=... when an account is linked; keep the
    # handler pointing at this exe (it may have moved after an update).
    register_protocol()
    try:
        import webview
    except Exception:
        log.exception("main: could not import webview")
        raise

    enable_gpu_rendering()

    api = LauncherApi()
    link_uri = link_uri_from_args(sys.argv[1:])
    page = webui_path()
    log.info("main: webui=%s exists=%s", page, page.is_file())
    # DevTools (F12) are off by default. Set MC_LAUNCHER_DEBUG=1 to enable them
    # (F12 tools + context menu + status bar). OPEN_DEVTOOLS=1 additionally
    # opens the DevTools window on launch. A remote debugging port can be added
    # with WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9222.
    debug = os.environ.get("MC_LAUNCHER_DEBUG", "").lower() in (
        "1", "true", "yes", "on")
    if debug:
        webview.settings["OPEN_DEVTOOLS_IN_DEBUG"] = bool(
            os.environ.get("MC_LAUNCHER_OPEN_DEVTOOLS"))
    window = webview.create_window(
        "Nexi Launcher", str(page), js_api=api,
        width=1180, height=780, min_size=(1000, 690),
        background_color="#030405",
        # The page draws its own title bar (logo, minimize, close); the
        # native frame would show a second one above it. easy_drag stays off so
        # only the .pywebview-drag-region strips move the window.
        frameless=True, easy_drag=False,
    )
    window.events.closing += api.on_close

    def open_link(uri, activate):
        # Called from the link server thread (or at startup with the URL
        # Windows passed to this very process).
        if activate:
            try:
                api.window_activate()
            except Exception:
                log.exception("main: could not activate the window")
        if uri:
            threading.Thread(target=api.nexi_handle_link, args=(uri,),
                             name="nexi-link", daemon=True).start()

    server = LinkServer(lambda uri: open_link(uri, True))
    if not server.start():
        # Another launcher is already running — hand it the link and leave.
        if forward_link(link_uri):
            log.info("main: nexi link forwarded to the running launcher")
            return
        log.warning("main: link port is busy but nobody answered")
    if link_uri:
        open_link(link_uri, False)

    def start_bypass():
        # Runs in its own thread: the UAC prompt must not block the window.
        try:
            api.zapret_autostart()
        except Exception:
            log.exception("main: zapret autostart failed")

    def on_loaded():
        log.info("main: page loaded, bridge ready")
        threading.Thread(target=start_bypass, name="zapret-autostart",
                         daemon=True).start()

    window.events.loaded += on_loaded
    log.info("main: starting webview (gui=edgechromium, debug=%s)",
             debug)
    webview.start(debug=debug, gui="edgechromium")
    log.info("main: webview stopped")


if __name__ == "__main__":
    main()
