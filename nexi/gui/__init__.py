"""Native Qt workspace for Nexi Launcher.

This is a second mode next to the pywebview window: it reuses the same
``nexi`` backend, the same instances and the same settings, but draws the
workspace with Qt widgets instead of the HTML page. Nothing here replaces or
changes the web UI; the mode is started with ``launcher_native.py``.
"""

__all__ = ["main"]


def main(argv=None):
    """Run the Qt workspace (imported lazily so PySide6 stays optional)."""
    from .app import main as run

    return run(argv)
