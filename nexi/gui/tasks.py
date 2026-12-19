"""Background calls into the launcher API with results on the Qt thread.

Network installs, Java downloads and game launches take seconds; running them
inside a click handler would freeze the window. :class:`TaskRunner` runs them
in a small thread pool and emits ``finished(name, result)`` from the worker,
which Qt queues onto the GUI thread because the runner lives there.
"""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor

from PySide6.QtCore import QObject, Signal

from ..logging_setup import log


class TaskRunner(QObject):
    finished = Signal(str, object)

    def __init__(self, parent=None, workers: int = 6):
        super().__init__(parent)
        self._pool = ThreadPoolExecutor(max_workers=workers,
                                        thread_name_prefix="nexi-gui")

    def run(self, name: str, func, *args, **kwargs) -> None:
        """Call ``func(*args, **kwargs)`` off the GUI thread."""

        def work():
            try:
                result = func(*args, **kwargs)
            except Exception as exc:  # noqa: BLE001 - reported to the window
                log.exception("native: task %s failed", name)
                result = {"ok": False, "error": str(exc)}
            self.finished.emit(str(name), result)

        self._pool.submit(work)

    def shutdown(self) -> None:
        self._pool.shutdown(wait=False, cancel_futures=True)
