"""pywebview-compatible window object that drives the Tauri window.

``nexi.api.window`` and ``nexi.api.update`` only need a handful of window
methods (minimize, maximize, restore, show, destroy, the maximized state and
edge resizing). :class:`TauriWindow` offers exactly those and forwards each
one to the Rust shell over the sidecar protocol.
"""

from __future__ import annotations

import threading

from ..logging_setup import log


class TauriWindow:
    """Stands in for ``webview.windows[0]`` when the page runs in Tauri."""

    is_tauri = True
    native = None  # no WinForms handle: the Rust side owns the HWND

    def __init__(self, bridge, on_close=None):
        self._bridge = bridge
        self._on_close = on_close
        self._close_lock = threading.Lock()
        self._closed = False

    # -- pywebview-like API ----------------------------------------------

    def minimize(self):
        self._ask("window.minimize")

    def maximize(self):
        self._ask("window.maximize")

    def restore(self):
        self._ask("window.restore")

    def show(self):
        self._ask("window.show")

    def activate(self):
        return bool(self._ask("window.activate"))

    def is_maximized(self):
        return bool(self._ask("window.is_maximized"))

    def resize(self, edge):
        return bool(self._ask("window.resize", edge=str(edge or "")))

    def destroy(self):
        # Save settings first: the shell exits as soon as it answers.
        self.close_once()
        self._ask("window.destroy")

    # -- used by the shell -------------------------------------------------

    def close_once(self):
        """Run the closing hook (``LauncherApi.on_close``) at most once."""
        with self._close_lock:
            if self._closed:
                return
            self._closed = True
        callback = self._on_close
        if callback is not None:
            try:
                callback()
            except Exception:
                log.exception("tauri: closing hook failed")

    def _ask(self, cmd, **args):
        try:
            return self._bridge.request(cmd, args, timeout=10.0)
        except Exception:
            log.exception("tauri: window command %s failed", cmd)
            return None
