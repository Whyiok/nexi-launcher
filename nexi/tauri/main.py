"""Backend entry point for the Tauri shell (``python -m nexi.tauri``).

Mirrors :func:`nexi.app.main` (single instance, nexi:// link server, closing
hook) but publishes the page over a loopback HTTP server and talks to the Rust
shell instead of pywebview.
"""

from __future__ import annotations

import os
import sys
import threading

from .protocol import SidecarBridge, open_protocol_streams
from .server import start_static_server
from .window import TauriWindow


def _webui_dir():
    from ..app import webui_path
    return webui_path().parent


def main():
    # Capture the protocol streams before logging rewrites sys.stdout.
    reader, writer = open_protocol_streams()

    from ..update import finish_update
    if finish_update(sys.argv[1:]):
        return 0

    from .. import config

    # One-time moves of old data must run before the API opens the folders.
    config.migrate_legacy_files()
    config.migrate_legacy_instances()

    from ..logging_setup import log, setup_logging
    setup_logging()
    log.info("tauri: starting backend")

    from ..app import _acquire_single_instance, register_protocol
    from ..protocol import LinkServer, forward_link, link_uri_from_args
    from ..api import LauncherApi
    from ..api.window import set_window_provider

    singleton = _acquire_single_instance()
    if singleton is False:
        log.warning("tauri: another launcher instance is already running")
        link_uri = link_uri_from_args(sys.argv[1:])
        if link_uri and forward_link(link_uri):
            log.info("tauri: nexi link forwarded to the running launcher")
        # Closing stdout tells the shell that no window should be shown.
        return 0
    register_protocol()

    bridge = SidecarBridge(reader, writer)

    try:
        api = LauncherApi()
    except Exception:
        log.exception("tauri: could not create the launcher API")
        return 1

    window = TauriWindow(bridge, on_close=api.on_close)
    set_window_provider(lambda: window)

    link_uri = link_uri_from_args(sys.argv[1:])
    # The Rust shell normally serves webui/ itself and tells us its address,
    # so the interface opens before this process finishes starting.
    url = os.environ.get("NEXI_WEBUI_URL", "").strip()
    server = None
    if not url:
        try:
            url, server = start_static_server(_webui_dir())
        except OSError:
            log.exception("tauri: could not start the web interface server")
            return 1

    bridge.serve(api, closing=window.close_once)

    def open_link(uri, activate):
        # Called from the link server thread (or at startup with the URL
        # Windows passed to this process).
        if activate:
            try:
                api.window_activate()
            except Exception:
                log.exception("tauri: could not activate the window")
        if uri:
            threading.Thread(target=api.nexi_handle_link, args=(uri,),
                             name="nexi-link", daemon=True).start()

    server_link = LinkServer(lambda uri: open_link(uri, True))
    if not server_link.start():
        # Another launcher is already running — hand it the link and leave.
        if forward_link(link_uri):
            log.info("tauri: nexi link forwarded to the running launcher")
            if server is not None:
                server.shutdown()
            return 0
        log.warning("tauri: link port is busy but nobody answered")
    if link_uri:
        open_link(link_uri, False)

    bridge.send_ready(url)
    log.info("tauri: backend ready")

    try:
        bridge.wait_closed()
    finally:
        log.info("tauri: shell went away, saving state")
        window.close_once()
        if server is not None:
            try:
                server.shutdown()
            except Exception:
                pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
