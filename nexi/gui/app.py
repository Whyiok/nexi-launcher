"""Starts the native Qt workspace (``python launcher_native.py``)."""

from __future__ import annotations

import sys
from pathlib import Path


def _icon_path() -> Path | None:
    if getattr(sys, "_MEIPASS", None):
        base = Path(sys._MEIPASS)
    else:
        base = Path(__file__).resolve().parents[2]
    path = base / "assets" / "nexi.ico"
    return path if path.is_file() else None


def main(argv=None) -> int:
    argv = list(sys.argv if argv is None else argv)

    try:
        from PySide6.QtGui import QIcon
        from PySide6.QtWidgets import QApplication
    except ImportError:
        print("PySide6 is required for the native mode: "
              "python -m pip install PySide6-Essentials", file=sys.stderr)
        return 2

    from .. import config

    config.migrate_legacy_files()
    config.migrate_legacy_instances()

    from ..logging_setup import log, setup_logging

    setup_logging()
    log.info("native: starting the Qt workspace")

    from .backend import Backend
    from .i18n import Texts
    from .main_window import MainWindow
    from .theme import apply_theme

    app = QApplication(argv)
    app.setApplicationName("Nexi Launcher")
    app.setApplicationDisplayName("Nexi Launcher")
    app.setOrganizationName("Nexi")
    icon = _icon_path()
    if icon is not None:
        app.setWindowIcon(QIcon(str(icon)))
    apply_theme(app)

    backend = Backend()
    app.aboutToQuit.connect(backend.close)
    window = MainWindow(backend, Texts(backend.language))
    window.show()
    code = app.exec()
    log.info("native: window closed")
    return int(code or 0)
