"""Dialogs of the native workspace."""

from __future__ import annotations

from PySide6.QtCore import Qt
from PySide6.QtGui import QFont
from PySide6.QtWidgets import (QCheckBox, QComboBox, QDialog, QGridLayout,
                               QHBoxLayout, QLabel, QLineEdit, QPlainTextEdit,
                               QProgressBar, QPushButton, QVBoxLayout,
                               QWidget)

from ..config import LOADER_LABELS

LOADER_ORDER = ("fabric", "quilt", "forge", "neoforge")


def _set_style(widget: QWidget, name: str) -> None:
    if widget.objectName() == name:
        return
    widget.setObjectName(name)
    style = widget.style()
    style.unpolish(widget)
    style.polish(widget)
    widget.update()


class NewInstanceDialog(QDialog):
    """Name, Minecraft version, loader and loader build, with an install log.

    All network work runs in the window's :class:`TaskRunner`; the dialog
    receives results through :meth:`handle_task` and live lines through
    :meth:`handle_event`.
    """

    def __init__(self, texts, backend, runner, parent: QWidget | None = None):
        super().__init__(parent)
        self.texts = texts
        self.backend = backend
        self.runner = runner
        self._versions: list[dict] = []
        self._builds_task = ""
        self._creating = False
        self._cancel_requested = False
        self.created = False

        self.setWindowTitle(texts("new_instance"))
        self.setModal(True)
        self.setMinimumWidth(520)

        layout = QVBoxLayout(self)
        layout.setContentsMargins(22, 20, 22, 18)
        layout.setSpacing(12)

        title = QLabel(texts("new_instance"))
        title.setObjectName("cardTitle")
        layout.addWidget(title)

        card = QWidget()
        grid = QGridLayout(card)
        grid.setContentsMargins(0, 0, 0, 0)
        grid.setHorizontalSpacing(18)
        grid.setVerticalSpacing(10)
        grid.setColumnStretch(1, 1)

        grid.addWidget(self._key(texts("name")), 0, 0)
        self.name_edit = QLineEdit()
        self.name_edit.setPlaceholderText(texts("name_placeholder"))
        grid.addWidget(self.name_edit, 0, 1)

        grid.addWidget(self._key(texts("version")), 1, 0)
        self.version_combo = QComboBox()
        self.version_combo.setMaxVisibleItems(18)
        grid.addWidget(self.version_combo, 1, 1)

        self.show_all = QCheckBox(texts("show_all"))
        self.show_all.toggled.connect(self._render_versions)
        grid.addWidget(self.show_all, 2, 1)

        grid.addWidget(self._key(texts("loader")), 3, 0)
        self.loader_combo = QComboBox()
        self.loader_combo.addItem(texts("loader_vanilla"), "")
        for key in LOADER_ORDER:
            self.loader_combo.addItem(LOADER_LABELS.get(key, key.title()), key)
        self.loader_combo.currentIndexChanged.connect(self._loader_changed)
        grid.addWidget(self.loader_combo, 3, 1)

        self.build_label = self._key(texts("build"))
        grid.addWidget(self.build_label, 4, 0)
        self.build_combo = QComboBox()
        self.build_combo.setMaxVisibleItems(18)
        grid.addWidget(self.build_combo, 4, 1)
        layout.addWidget(card)

        self.status = QLabel(texts("loading_versions"))
        self.status.setObjectName("muted")
        self.status.setWordWrap(True)
        layout.addWidget(self.status)

        self.progress = QProgressBar()
        self.progress.setRange(0, 0)
        self.progress.hide()
        layout.addWidget(self.progress)

        self.log_view = QPlainTextEdit()
        self.log_view.setObjectName("logView")
        self.log_view.setReadOnly(True)
        self.log_view.setMaximumBlockCount(2000)
        self.log_view.setFixedHeight(150)
        self.log_view.setFont(QFont("Consolas", 9))
        self.log_view.hide()
        layout.addWidget(self.log_view)

        buttons = QHBoxLayout()
        buttons.setContentsMargins(0, 4, 0, 0)
        buttons.setSpacing(8)
        buttons.addStretch(1)
        self.cancel_button = QPushButton(texts("cancel"))
        self.cancel_button.setCursor(Qt.PointingHandCursor)
        self.cancel_button.clicked.connect(self.reject)
        self.create_button = QPushButton(texts("create"))
        self.create_button.setObjectName("primary")
        self.create_button.setCursor(Qt.PointingHandCursor)
        self.create_button.clicked.connect(self._create)
        buttons.addWidget(self.cancel_button)
        buttons.addWidget(self.create_button)
        layout.addLayout(buttons)

        self.version_combo.currentIndexChanged.connect(self._version_changed)
        self._loader_changed()

        self.runner.run("versions", self.backend.versions, False)

    @staticmethod
    def _key(text: str) -> QLabel:
        label = QLabel(text)
        label.setObjectName("factKey")
        label.setAlignment(Qt.AlignLeft | Qt.AlignVCenter)
        return label

    # -- versions ---------------------------------------------------------
    def _render_versions(self) -> None:
        if not self._versions:
            return
        current = self.version_combo.currentData()
        show_all = self.show_all.isChecked()
        self.version_combo.blockSignals(True)
        self.version_combo.clear()
        selected = 0
        for entry in self._versions:
            kind = str(entry.get("type") or "")
            if not show_all and kind not in ("release", "installed"):
                continue
            version_id = str(entry.get("id") or "")
            label = version_id
            if kind == "installed":
                label = f"{version_id}  ({self.texts('installed_tag')})"
            self.version_combo.addItem(label, version_id)
            if version_id == current:
                selected = self.version_combo.count() - 1
        if self.version_combo.count():
            self.version_combo.setCurrentIndex(max(0, selected))
        self.version_combo.blockSignals(False)
        self._version_changed()

    def _set_versions(self, result: dict) -> None:
        error = str(result.get("error") or "")
        entries = [entry for entry in (result.get("versions") or [])
                   if isinstance(entry, dict)]
        self._versions = entries
        if not entries:
            self._set_status(error or self.texts("versions_error"), error_style=True)
            return
        self._set_status("")
        self._render_versions()

    def _loader_changed(self) -> None:
        modded = bool(self.loader_combo.currentData())
        self.build_label.setVisible(modded)
        self.build_combo.setVisible(modded)
        self._load_builds()

    def _version_changed(self) -> None:
        self._load_builds()

    def _load_builds(self) -> None:
        loader = str(self.loader_combo.currentData() or "")
        version = str(self.version_combo.currentData() or "")
        self._builds_task = ""
        self.build_combo.clear()
        if not loader or not version:
            return
        self._builds_task = f"builds:{loader}:{version}"
        self.build_combo.addItem(self.texts("loading_builds"), "")
        self.runner.run(self._builds_task, self.backend.builds,
                        loader, version)

    def _set_builds(self, result: dict) -> None:
        self.build_combo.clear()
        builds = [entry for entry in (result.get("builds") or [])
                  if isinstance(entry, dict)]
        if not builds:
            message = (str(result.get("error") or "")
                       or str(result.get("note") or "")
                       or self.texts("no_builds"))
            self._set_status(message, error_style=True)
            return
        for entry in builds:
            version = str(entry.get("version") or "")
            label = str(entry.get("label") or version)
            self.build_combo.addItem(label, version)
        self._set_status(str(result.get("note") or ""))

    # -- status -----------------------------------------------------------
    def _set_status(self, text: str, error_style: bool = False) -> None:
        self.status.setText(str(text))
        _set_style(self.status, "errorText" if error_style else "muted")

    # -- creating ---------------------------------------------------------
    def _create(self) -> None:
        if self._creating:
            return
        version_id = str(self.version_combo.currentData() or "")
        loader_key = str(self.loader_combo.currentData() or "")
        if not version_id:
            self._set_status(self.texts("select_version_first"),
                             error_style=True)
            return
        loader_version = ""
        if loader_key:
            loader_version = str(self.build_combo.currentData() or "")
            if not loader_version:
                if not self.build_combo.count():
                    message = self.texts("no_builds")
                elif self._builds_task:
                    message = self.texts("loading_builds")
                else:
                    message = self.texts("pick_build_first")
                self._set_status(message, error_style=True)
                return
        self._creating = True
        self._cancel_requested = False
        self._set_status("")
        self.log_view.clear()
        self.log_view.show()
        self.progress.setRange(0, 0)
        self.progress.show()
        self.adjustSize()
        name = self.name_edit.text().strip()
        self.runner.run("create", self.backend.create, name, version_id,
                        loader_key or None, loader_version or None)

    def _finish_create(self, result: dict) -> None:
        self._creating = False
        self._cancel_requested = False
        self.progress.hide()
        if result.get("ok"):
            self.created = True
            self.accept()
            return
        if result.get("cancelled"):
            self._set_status(self.texts("cancelled"), error_style=True)
        else:
            self._set_status(str(result.get("error")
                                 or self.texts("versions_error")),
                             error_style=True)

    # -- callbacks from the window ---------------------------------------
    def handle_task(self, name: str, result) -> None:
        if not isinstance(result, dict):
            result = {}
        if name == "versions":
            self._set_versions(result)
        elif name == self._builds_task and name:
            self._set_builds(result)
        elif name == "create":
            self._finish_create(result)

    def handle_event(self, event: dict) -> None:
        if not self._creating:
            return
        kind = str(event.get("t") or "")
        if kind == "log" and str(event.get("channel") or "") == "create":
            line = str(event.get("line") or "")
            if line:
                self.log_view.appendPlainText(line)
        elif kind == "progress":
            try:
                value = int(event.get("value") or 0)
                total = int(event.get("total") or 0)
            except (TypeError, ValueError):
                return
            if total > 0:
                self.progress.setRange(0, 100)
                self.progress.setValue(max(0, min(100, value * 100 // total)))

    def reject(self) -> None:
        if self._creating:
            if not self._cancel_requested:
                self._cancel_requested = True
                self._set_status(self.texts("cancelled"))
                self.backend.cancel()
            return
        super().reject()
