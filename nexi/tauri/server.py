"""Loopback HTTP server that publishes ``webui/`` to the Tauri webview.

pywebview used to serve the page on its own loopback server, which is why the
interface could use plain scripts and relative URLs. Tauri loads the page from
this server instead; only files inside ``webui/`` are reachable.
"""

from __future__ import annotations

import threading
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from ..logging_setup import log

_REVALIDATE = (".html", ".js", ".css", ".svg", ".json")


class _Handler(SimpleHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "NexiWebUI/1.0"

    def end_headers(self):
        path = self.path.split("?", 1)[0].lower()
        # Scripts and styles must not stick in the WebView cache between
        # updates; fonts and images may.
        if path.endswith(_REVALIDATE) or path in ("", "/"):
            self.send_header("Cache-Control", "no-store")
        else:
            self.send_header("Cache-Control", "max-age=3600")
        super().end_headers()

    def log_message(self, *args):
        """Keep the web server out of the launcher log."""


def start_static_server(directory):
    """Serve *directory* on a random loopback port; return ``(url, server)``."""
    root = str(Path(directory).resolve())
    handler = partial(_Handler, directory=root)
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    server.daemon_threads = True
    thread = threading.Thread(target=server.serve_forever,
                              name="tauri-webui", daemon=True)
    thread.start()
    port = server.server_address[1]
    url = f"http://127.0.0.1:{port}/index.html"
    log.info("tauri: webui served from %s at %s", root, url)
    return url, server
