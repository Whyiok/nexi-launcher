"""Native window controls for the launcher's custom title bar."""

import ctypes
import os

_EDGE_CODES = {
    "left": 10, "right": 11, "top": 12, "topleft": 13,
    "topright": 14, "bottom": 15, "bottomleft": 16, "bottomright": 17,
}
_WM_NCLBUTTONDOWN = 0x00A1
_MAXIMIZED = 2

# The Tauri shell installs its own window object here (see nexi/tauri). When
# it is None the controls drive the pywebview window as before.
_window_provider = None


def set_window_provider(provider):
    """Register the callable that returns the active window object."""
    global _window_provider
    _window_provider = provider


class WindowApi:
    @staticmethod
    def _app_window():
        """The active window, or None while the bridge is starting."""
        if _window_provider is not None:
            try:
                return _window_provider()
            except Exception:
                return None
        try:
            import webview
        except Exception:
            return None
        windows = getattr(webview, "windows", None) or []
        return windows[0] if windows else None

    def window_minimize(self):
        window = self._app_window()
        if window is None:
            return {"ok": False}
        window.minimize()
        return {"ok": True}

    @staticmethod
    def _is_maximized(window):
        # The Tauri window knows its state itself; pywebview exposes it
        # through the WinForms form (and its own resize/restore methods must
        # not be mistaken for the Tauri helpers below).
        if getattr(window, "is_tauri", False):
            probe = getattr(window, "is_maximized", None)
            if callable(probe):
                try:
                    return bool(probe())
                except Exception:
                    return False
        native = getattr(window, "native", None)
        try:
            return bool(native is not None
                        and int(getattr(native, "WindowState", 0)) == _MAXIMIZED)
        except (TypeError, ValueError):
            return False

    def window_state(self):
        """Report the current maximized state (the page syncs its glyph)."""
        window = self._app_window()
        if window is None:
            return {"ok": False, "maximized": False}
        return {"ok": True, "maximized": self._is_maximized(window)}

    @staticmethod
    def _fit_to_work_area(native):
        """Keep the taskbar visible when the frameless window is maximized.

        A borderless WinForms form maximized by Windows grows to the whole
        monitor rectangle, which covers the taskbar. ``MaximizedBounds`` tells
        WinForms to use the monitor's working area instead, so the maximized
        window stops above the taskbar.
        """
        if native is None:
            return False
        try:
            import clr  # noqa: F401  (loaded by pywebview)
            import System.Windows.Forms as WinForms
            from System import Func, Type

            def apply():
                native.MaximizedBounds = (
                    WinForms.Screen.FromControl(native).WorkingArea)

            if getattr(native, "InvokeRequired", False):
                native.Invoke(Func[Type](apply))
            else:
                apply()
            return True
        except Exception:
            return False

    def window_toggle_maximize(self):
        window = self._app_window()
        if window is None:
            return {"ok": False, "maximized": False}
        maximized = self._is_maximized(window)
        if maximized:
            window.restore()
        else:
            # Set the bounds before maximizing: afterwards Windows has already
            # sized the borderless window over the taskbar.
            self._fit_to_work_area(getattr(window, "native", None))
            window.maximize()
        return {"ok": True, "maximized": not maximized}

    def window_activate(self):
        """Bring the window to the front (a second launch or a nexi:// link)."""
        window = self._app_window()
        if window is None:
            return {"ok": False}
        if getattr(window, "is_tauri", False):
            activate = getattr(window, "activate", None)
            if callable(activate):
                try:
                    return {"ok": bool(activate())}
                except Exception:
                    return {"ok": False}
        try:
            window.restore()
        except Exception:
            pass
        try:
            window.show()
        except Exception:
            pass
        if os.name == "nt":
            native = getattr(window, "native", None)
            handle = (getattr(native, "Handle", None)
                      if native is not None else None)
            if handle is not None:
                try:
                    user32 = ctypes.windll.user32
                    user32.ShowWindow(ctypes.c_void_p(int(handle)), 9)
                    user32.SetForegroundWindow(ctypes.c_void_p(int(handle)))
                except Exception:
                    pass
        return {"ok": True}

    def window_close(self):
        window = self._app_window()
        if window is None:
            return {"ok": False}
        # Closing the form raises pywebview's closing event, so on_close()
        # still saves the settings. TauriWindow.destroy() calls the same hook.
        window.destroy()
        return {"ok": True}

    def window_resize(self, edge):
        """Start a native resize from one of the frameless window's edges."""
        edge = str(edge or "")
        window = self._app_window()
        if getattr(window, "is_tauri", False):
            custom = getattr(window, "resize", None)
            if callable(custom):
                try:
                    return {"ok": bool(custom(edge))}
                except Exception:
                    return {"ok": False}
        if os.name != "nt" or edge not in _EDGE_CODES:
            return {"ok": False}
        native = getattr(window, "native", None) if window is not None else None
        handle = getattr(native, "Handle", None) if native is not None else None
        if handle is None:
            return {"ok": False}
        try:
            user32 = ctypes.windll.user32
            user32.ReleaseCapture()
            # Let Windows run its own resize loop; this call returns once the
            # mouse button is released.
            user32.SendMessageW(ctypes.c_void_p(int(handle)),
                                _WM_NCLBUTTONDOWN, _EDGE_CODES[edge], 0)
        except (AttributeError, OSError):
            return {"ok": False}
        return {"ok": True}
