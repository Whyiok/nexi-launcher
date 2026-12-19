"""The instance workspace: header, page tabs and their panes."""

from __future__ import annotations

import os
from datetime import datetime

from PySide6.QtCore import QRectF, QSize, Qt, QTimer
from PySide6.QtGui import (QColor, QFont, QIcon, QPainter, QPainterPath,
                           QPixmap)
from PySide6.QtWidgets import (QComboBox, QFrame, QGridLayout, QHBoxLayout,
                               QLabel, QLineEdit, QListWidget,
                               QListWidgetItem, QMenu, QMessageBox,
                               QPlainTextEdit, QPushButton, QSizePolicy,
                               QSpinBox, QTabWidget, QVBoxLayout, QWidget)

from . import theme
from .widgets import pixmap_for

MODDED_LOADERS = ("fabric", "forge", "neoforge", "quilt")


def _restyle(widget: QWidget) -> None:
    """Re-apply the stylesheet after an objectName change."""
    style = widget.style()
    style.unpolish(widget)
    style.polish(widget)
    widget.update()


def _format_last_played(timestamp, never: str) -> str:
    try:
        value = float(timestamp or 0)
    except (TypeError, ValueError):
        value = 0
    if value <= 0:
        return never
    try:
        return datetime.fromtimestamp(value).strftime("%d.%m.%Y %H:%M")
    except (OSError, ValueError):
        return never


def _format_playtime(seconds, texts) -> str:
    try:
        total = max(0, int(seconds or 0))
    except (TypeError, ValueError):
        total = 0
    if total <= 0:
        return "—"
    if total >= 3600:
        return texts("hours", f"{total / 3600:.1f}")
    return texts("minutes", max(1, total // 60))


def _size_label(size) -> str:
    try:
        value = float(size or 0)
    except (TypeError, ValueError):
        return ""
    if value <= 0:
        return ""
    if value >= 1024 * 1024:
        return f"{value / (1024 * 1024):.1f} MB"
    return f"{max(1, int(value // 1024))} KB"


def _toolbar(count_label: QLabel, *buttons: QWidget) -> QHBoxLayout:
    row = QHBoxLayout()
    row.setContentsMargins(0, 0, 0, 0)
    row.setSpacing(8)
    row.addWidget(count_label)
    row.addStretch(1)
    for button in buttons:
        row.addWidget(button)
    return row


def _button(text: str, slot) -> QPushButton:
    button = QPushButton(text)
    button.setCursor(Qt.PointingHandCursor)
    button.clicked.connect(lambda _=False: slot())
    return button


def _content_list() -> QListWidget:
    widget = QListWidget()
    widget.setObjectName("content")
    widget.setSelectionMode(QListWidget.SingleSelection)
    widget.setVerticalScrollMode(QListWidget.ScrollPerPixel)
    widget.setHorizontalScrollBarPolicy(Qt.ScrollBarAlwaysOff)
    widget.setMouseTracking(True)
    return widget


def _empty_label(text: str) -> QLabel:
    label = QLabel(text)
    label.setObjectName("muted")
    label.setAlignment(Qt.AlignCenter)
    label.setWordWrap(True)
    label.hide()
    return label


class ProfileIcon(QWidget):
    """A rounded 52 px build icon that falls back to the name's first letter."""

    def __init__(self, size: int = 52, parent: QWidget | None = None):
        super().__init__(parent)
        self._size = size
        self.setFixedSize(size, size)
        self._pixmap: QPixmap | None = None
        self._letter = "?"

    def set_icon(self, pixmap: QPixmap | None, name: str) -> None:
        self._pixmap = pixmap
        self._letter = (str(name or "?").strip()[:1] or "?").upper()
        self.update()

    def paintEvent(self, event):  # noqa: N802 - Qt API
        painter = QPainter(self)
        painter.setRenderHint(QPainter.Antialiasing, True)
        rect = QRectF(0.5, 0.5, self._size - 1, self._size - 1)
        painter.setPen(Qt.NoPen)
        painter.setBrush(QColor(theme.ACCENT_SOFT))
        painter.drawRoundedRect(rect, 12, 12)

        if self._pixmap is not None and not self._pixmap.isNull():
            clip = QPainterPath()
            clip.addRoundedRect(rect, 12, 12)
            painter.save()
            painter.setClipPath(clip)
            ratio = self.devicePixelRatioF() or 1.0
            target = self._pixmap.scaled(
                int(self._size * ratio), int(self._size * ratio),
                Qt.KeepAspectRatio, Qt.SmoothTransformation)
            target.setDevicePixelRatio(ratio)
            painter.drawPixmap(
                (self._size - target.width() / ratio) / 2,
                (self._size - target.height() / ratio) / 2, target)
            painter.restore()
            return

        font = QFont(self.font())
        font.setPointSizeF(font.pointSizeF() + 7)
        font.setWeight(QFont.DemiBold)
        painter.setFont(font)
        painter.setPen(QColor(theme.ACCENT))
        painter.drawText(rect, Qt.AlignCenter, self._letter)


class OverviewPage(QWidget):
    """Read-only facts about the build, straight from the backend summary."""

    FIELDS = ("minecraft", "loader", "memory", "account", "playtime",
              "last_played", "game_folder")

    def __init__(self, texts, parent: QWidget | None = None):
        super().__init__(parent)
        self.texts = texts
        layout = QVBoxLayout(self)
        layout.setContentsMargins(22, 18, 22, 18)
        layout.setSpacing(12)

        card = QFrame()
        card.setObjectName("card")
        grid = QGridLayout(card)
        grid.setContentsMargins(18, 16, 18, 16)
        grid.setHorizontalSpacing(24)
        grid.setVerticalSpacing(11)
        grid.setColumnStretch(1, 1)

        self.values: dict[str, QLabel] = {}
        for row, key in enumerate(self.FIELDS):
            label = QLabel(texts(key))
            label.setObjectName("factKey")
            label.setAlignment(Qt.AlignLeft | Qt.AlignTop)
            value = QLabel("—")
            value.setObjectName("factValue")
            value.setWordWrap(key == "game_folder")
            value.setTextInteractionFlags(Qt.TextSelectableByMouse)
            value.setAlignment(Qt.AlignLeft | Qt.AlignTop)
            value.setSizePolicy(QSizePolicy.Ignored, QSizePolicy.Preferred)
            grid.addWidget(label, row, 0)
            grid.addWidget(value, row, 1)
            self.values[key] = value
        layout.addWidget(card)

        note = QLabel(texts("overview_note"))
        note.setObjectName("cardText")
        layout.addWidget(note)
        layout.addStretch(1)

    def set_instance(self, summary: dict, account: str) -> None:
        texts = self.texts
        loader = str(summary.get("loader") or "")
        if loader in MODDED_LOADERS:
            loader_text = (f"{summary.get('loader_label') or loader.title()} "
                           f"{summary.get('loader_version') or ''}").strip()
        else:
            loader_text = texts("vanilla")

        values = {
            "minecraft": str(summary.get("base") or summary.get("version") or "—"),
            "loader": loader_text,
            "memory": texts("gb", summary.get("ram") or "—"),
            "account": account or texts("no_account"),
            "playtime": _format_playtime(summary.get("playtime"), texts),
            "last_played": _format_last_played(summary.get("last_played"),
                                               texts("never")),
            "game_folder": str(summary.get("path") or "—"),
        }
        for key, label in self.values.items():
            label.setText(values.get(key, "—"))


class ModsPage(QWidget):
    """Installed mods: checkbox toggles the jar, context menu removes it."""

    def __init__(self, host: "Workspace", parent: QWidget | None = None):
        super().__init__(parent)
        self.host = host
        texts = host.texts
        self._slug = ""
        self._loading = False

        layout = QVBoxLayout(self)
        layout.setContentsMargins(22, 18, 22, 18)
        layout.setSpacing(10)

        self.count_label = QLabel("")
        self.count_label.setObjectName("muted")
        refresh = _button(texts("refresh"), host.refresh_contents)
        open_button = _button(texts("folder"), lambda: host.open_folder("mods"))
        layout.addLayout(_toolbar(self.count_label, refresh, open_button))

        self.list = _content_list()
        self.list.itemChanged.connect(self._toggled)
        self.list.setContextMenuPolicy(Qt.CustomContextMenu)
        self.list.customContextMenuRequested.connect(self._menu)
        layout.addWidget(self.list, 1)

        self.empty = _empty_label(texts("no_mods"))
        layout.addWidget(self.empty, 1)

    def set_slug(self, slug: str) -> None:
        self._slug = slug
        self._loading = True
        self.list.clear()
        self._loading = False
        self.count_label.setText("")
        self.empty.hide()
        self.list.show()

    def set_contents(self, contents: dict) -> None:
        texts = self.host.texts
        mods = [mod for mod in (contents.get("mods") or [])
                if isinstance(mod, dict)]
        self._loading = True
        self.list.clear()
        for mod in mods:
            filename = str(mod.get("filename") or "")
            title = str(mod.get("title") or filename)
            version = str(mod.get("version") or mod.get("jar_version") or "")
            label = f"{title}  ·  {version}" if version else title
            item = QListWidgetItem(label)
            item.setFlags(item.flags() | Qt.ItemIsUserCheckable)
            item.setCheckState(Qt.Checked if mod.get("enabled", True)
                               else Qt.Unchecked)
            if not mod.get("enabled", True):
                item.setForeground(QColor(theme.TEXT_FAINT))
            item.setData(Qt.UserRole, {
                "filename": filename,
                "project_id": str(mod.get("project_id") or ""),
                "title": title,
            })
            item.setToolTip(filename)
            self.list.addItem(item)
        self._loading = False
        self.count_label.setText(texts("count_mods", len(mods)))
        self.list.setVisible(bool(mods))
        self.empty.setVisible(not mods)

    def _toggled(self, item: QListWidgetItem) -> None:
        if self._loading:
            return
        data = item.data(Qt.UserRole) or {}
        enabled = item.checkState() == Qt.Checked
        item.setForeground(QColor(theme.TEXT if enabled else theme.TEXT_FAINT))
        self.host.run("mods_toggle", self.host.backend.mods_toggle,
                      data.get("filename", ""), enabled, self._slug)

    def _menu(self, pos) -> None:
        item = self.list.itemAt(pos)
        if item is None:
            return
        data = item.data(Qt.UserRole) or {}
        menu = QMenu(self)
        remove = menu.addAction(self.host.texts("uninstall"))
        chosen = menu.exec(self.list.viewport().mapToGlobal(pos))
        if chosen is not remove:
            return
        texts = self.host.texts
        answer = QMessageBox.question(
            self, texts("uninstall_title"),
            texts("uninstall_text", data.get("filename", "")),
            QMessageBox.Yes | QMessageBox.No, QMessageBox.No)
        if answer == QMessageBox.Yes:
            self.host.run("mods_uninstall", self.host.backend.mods_uninstall,
                          data.get("project_id", ""), data.get("filename", ""),
                          self._slug)


class PacksPage(QWidget):
    """Resource packs or shader packs of one build."""

    def __init__(self, host: "Workspace", folder_kind: str, contents_key: str,
                 parent: QWidget | None = None):
        super().__init__(parent)
        self.host = host
        texts = host.texts
        self._folder_kind = folder_kind
        self._contents_key = contents_key

        layout = QVBoxLayout(self)
        layout.setContentsMargins(22, 18, 22, 18)
        layout.setSpacing(10)

        self.count_label = QLabel("")
        self.count_label.setObjectName("muted")
        refresh = _button(texts("refresh"), host.refresh_contents)
        open_button = _button(
            texts("folder"), lambda: host.open_folder(folder_kind))
        layout.addLayout(_toolbar(self.count_label, refresh, open_button))

        self.list = _content_list()
        self.list.itemDoubleClicked.connect(self._open_item)
        layout.addWidget(self.list, 1)

        self.empty = _empty_label(texts("no_packs"))
        layout.addWidget(self.empty, 1)

    def set_slug(self, slug: str) -> None:
        self.list.clear()
        self.count_label.setText("")
        self.empty.hide()
        self.list.show()

    def set_contents(self, contents: dict) -> None:
        entries = [entry for entry in (contents.get(self._contents_key) or [])
                   if isinstance(entry, dict)]
        self.list.clear()
        for entry in entries:
            name = str(entry.get("title") or entry.get("name")
                       or entry.get("filename") or "")
            filename = str(entry.get("filename") or "")
            size = _size_label(entry.get("size"))
            label = f"{name}  ·  {size}" if size else name
            item = QListWidgetItem(label)
            item.setData(Qt.UserRole, filename)
            item.setToolTip(filename)
            self.list.addItem(item)
        self.count_label.setText(self.host.texts("count_packs", len(entries)))
        self.list.setVisible(bool(entries))
        self.empty.setVisible(not entries)

    def _open_item(self, item: QListWidgetItem) -> None:
        filename = str(item.data(Qt.UserRole) or "")
        if filename:
            self.host.open_folder(self._folder_kind, filename)


class WorldsPage(QWidget):
    """Saves of one build; a world can be opened straight from here."""

    def __init__(self, host: "Workspace", parent: QWidget | None = None):
        super().__init__(parent)
        self.host = host
        texts = host.texts
        self._slug = ""

        layout = QVBoxLayout(self)
        layout.setContentsMargins(22, 18, 22, 18)
        layout.setSpacing(10)

        self.count_label = QLabel("")
        self.count_label.setObjectName("muted")
        self.play_button = _button(texts("play_world"), self._play_selected)
        refresh = _button(texts("refresh"), host.refresh_contents)
        open_button = _button(texts("folder"), lambda: host.open_folder("worlds"))
        layout.addLayout(_toolbar(self.count_label, self.play_button, refresh,
                                  open_button))

        self.list = _content_list()
        self.list.itemDoubleClicked.connect(lambda _item: self._play_selected())
        layout.addWidget(self.list, 1)

        self.empty = _empty_label(texts("no_worlds"))
        layout.addWidget(self.empty, 1)

    def set_slug(self, slug: str) -> None:
        self._slug = slug
        self.list.clear()
        self.count_label.setText("")
        self.empty.hide()
        self.list.show()

    def set_contents(self, contents: dict) -> None:
        worlds = [world for world in (contents.get("worlds") or [])
                  if isinstance(world, dict)]
        self.list.clear()
        for world in worlds:
            name = str(world.get("name") or "")
            parts = [part for part in (
                str(world.get("modified") or ""),
                _size_label(world.get("size")),
            ) if part]
            label = f"{name}  ·  {'  ·  '.join(parts)}" if parts else name
            item = QListWidgetItem(label)
            item.setData(Qt.UserRole, name)
            item.setToolTip(name)
            self.list.addItem(item)
        self.count_label.setText(self.host.texts("count_worlds", len(worlds)))
        self.list.setVisible(bool(worlds))
        self.empty.setVisible(not worlds)

    def _play_selected(self) -> None:
        item = self.list.currentItem()
        if item is None:
            self.host.notice(self.host.texts("select_world"))
            return
        name = str(item.data(Qt.UserRole) or "")
        if name:
            self.host.play_world(name)


class ScreenshotsPage(QWidget):
    """A thumbnail grid over the build's ``screenshots`` folder."""

    THUMB = QSize(176, 99)

    def __init__(self, host: "Workspace", parent: QWidget | None = None):
        super().__init__(parent)
        self.host = host
        texts = host.texts
        self._folder = ""

        layout = QVBoxLayout(self)
        layout.setContentsMargins(22, 18, 22, 18)
        layout.setSpacing(10)

        self.count_label = QLabel("")
        self.count_label.setObjectName("muted")
        refresh = _button(texts("refresh"), host.refresh_contents)
        open_button = _button(
            texts("folder"), lambda: host.open_folder("screenshots"))
        layout.addLayout(_toolbar(self.count_label, refresh, open_button))

        self.grid = QListWidget()
        self.grid.setObjectName("shots")
        self.grid.setViewMode(QListWidget.IconMode)
        self.grid.setIconSize(self.THUMB)
        self.grid.setGridSize(QSize(196, 136))
        self.grid.setResizeMode(QListWidget.Adjust)
        self.grid.setMovement(QListWidget.Static)
        self.grid.setWordWrap(True)
        self.grid.setSelectionMode(QListWidget.SingleSelection)
        self.grid.setUniformItemSizes(True)
        self.grid.itemDoubleClicked.connect(self._open_item)
        layout.addWidget(self.grid, 1)

        self.empty = _empty_label(texts("no_screenshots"))
        layout.addWidget(self.empty, 1)

    def set_slug(self, slug: str) -> None:
        self.grid.clear()
        self.count_label.setText("")
        self._folder = ""
        self.empty.hide()
        self.grid.show()

    def set_folder(self, folder: str) -> None:
        self._folder = str(folder or "")

    def set_contents(self, contents: dict) -> None:
        shots = [shot for shot in (contents.get("screenshots") or [])
                 if isinstance(shot, dict)]
        self.grid.clear()
        for shot in shots:
            name = str(shot.get("name") or "")
            if not name or not self._folder:
                continue
            pixmap = QPixmap(os.path.join(self._folder, name))
            item = QListWidgetItem(name)
            if not pixmap.isNull():
                scaled = pixmap.scaled(self.THUMB * 2, Qt.KeepAspectRatio,
                                       Qt.SmoothTransformation)
                item.setIcon(QIcon(scaled))
            item.setData(Qt.UserRole, name)
            item.setToolTip(name)
            self.grid.addItem(item)
        self.count_label.setText(self.host.texts("count_shots", len(shots)))
        self.grid.setVisible(bool(shots))
        self.empty.setVisible(not shots)

    def _open_item(self, item: QListWidgetItem) -> None:
        name = str(item.data(Qt.UserRole) or "")
        if name:
            self.host.open_folder("screenshots", name)


class LogsPage(QWidget):
    """Tails the game's latest.log or the launcher's own rotating log."""

    def __init__(self, host: "Workspace", parent: QWidget | None = None):
        super().__init__(parent)
        self.host = host
        texts = host.texts
        self._slug = ""
        self._source = "game"

        layout = QVBoxLayout(self)
        layout.setContentsMargins(22, 18, 22, 18)
        layout.setSpacing(10)

        tool_row = QHBoxLayout()
        tool_row.setContentsMargins(0, 0, 0, 0)
        tool_row.setSpacing(8)
        self.source = QComboBox()
        self.source.addItem(texts("game_log"), "game")
        self.source.addItem(texts("launcher_log"), "launcher")
        self.source.setFixedWidth(190)
        self.source.currentIndexChanged.connect(self._source_changed)
        tool_row.addWidget(self.source)
        tool_row.addStretch(1)
        refresh = _button(texts("refresh"), self.reload)
        open_button = _button(texts("folder"), lambda: host.open_folder("logs"))
        self.share_button = _button(texts("share_mclogs"), self._share)
        tool_row.addWidget(refresh)
        tool_row.addWidget(open_button)
        tool_row.addWidget(self.share_button)
        layout.addLayout(tool_row)

        self.view = QPlainTextEdit()
        self.view.setObjectName("logView")
        self.view.setReadOnly(True)
        self.view.setLineWrapMode(QPlainTextEdit.NoWrap)
        self.view.setMaximumBlockCount(5000)
        self.view.setPlaceholderText(texts("no_log"))
        self.view.setFont(QFont("Consolas", 9))
        layout.addWidget(self.view, 1)

        self._timer = QTimer(self)
        self._timer.setInterval(800)
        self._timer.timeout.connect(self._tick)

    # The timer runs only while the pane is on screen.
    def showEvent(self, event):  # noqa: N802 - Qt API
        super().showEvent(event)
        self._timer.start()

    def hideEvent(self, event):  # noqa: N802 - Qt API
        super().hideEvent(event)
        self._timer.stop()

    def set_slug(self, slug: str) -> None:
        self._slug = slug
        self.reload()

    def _source_changed(self) -> None:
        self._source = str(self.source.currentData() or "game")
        self.reload()

    def reload(self) -> None:
        if not self._slug:
            self.view.clear()
            return
        backend = self.host.backend
        if self._source == "game":
            data = backend.game_logs_open()
        else:
            data = backend.logs_open()
        self.view.setPlainText(str(data.get("text") or ""))
        self._scroll_to_end()

    def _tick(self) -> None:
        if not self._slug:
            return
        backend = self.host.backend
        if self._source == "game":
            data = backend.game_logs_read()
        else:
            data = backend.logs_read()
        text = str(data.get("text") or "")
        if data.get("reset"):
            self.view.clear()
        if not text:
            return
        bar = self.view.verticalScrollBar()
        at_end = bar.value() >= bar.maximum() - 4
        cursor = self.view.textCursor()
        cursor.movePosition(cursor.MoveOperation.End)
        cursor.insertText(text)
        if at_end:
            self.view.setTextCursor(cursor)
            self._scroll_to_end()

    def _share(self) -> None:
        from PySide6.QtWidgets import QApplication
        if not self._slug:
            QMessageBox.information(self, self.host.texts("share_mclogs"),
                                    self.host.texts("mclogs_failed"))
            return
        backend = self.host.backend
        self.share_button.setEnabled(False)
        self.share_button.setText(self.host.texts("share_mclogs") + "…")
        try:
            if self._source == "game":
                result = backend.share_game_log()
            else:
                result = backend.share_launcher_log()
        finally:
            self.share_button.setEnabled(True)
            self.share_button.setText(self.host.texts("share_mclogs"))
        url = str((result or {}).get("url") or "")
        if (result or {}).get("ok") and url:
            QApplication.clipboard().setText(url)
            QMessageBox.information(self, self.host.texts("share_mclogs"),
                                    self.host.texts("mclogs_done", url))
        else:
            QMessageBox.warning(
                self, self.host.texts("share_mclogs"),
                str((result or {}).get("error")
                    or self.host.texts("mclogs_failed")))

    def _scroll_to_end(self) -> None:
        bar = self.view.verticalScrollBar()
        bar.setValue(bar.maximum())


class SettingsPage(QWidget):
    """Per-build memory, account and extra Java arguments."""

    def __init__(self, host: "Workspace", parent: QWidget | None = None):
        super().__init__(parent)
        self.host = host
        texts = host.texts

        layout = QVBoxLayout(self)
        layout.setContentsMargins(22, 18, 22, 18)
        layout.setSpacing(12)

        card = QFrame()
        card.setObjectName("card")
        grid = QGridLayout(card)
        grid.setContentsMargins(18, 16, 18, 16)
        grid.setHorizontalSpacing(20)
        grid.setVerticalSpacing(12)
        grid.setColumnStretch(1, 1)

        def field_label(key: str) -> QLabel:
            label = QLabel(texts(key))
            label.setObjectName("factKey")
            label.setAlignment(Qt.AlignLeft | Qt.AlignVCenter)
            return label

        grid.addWidget(field_label("memory"), 0, 0)
        self.ram_spin = QSpinBox()
        self.ram_spin.setRange(1, 16)
        self.ram_spin.setSuffix(" GB")
        self.ram_spin.setFixedWidth(110)
        grid.addWidget(self.ram_spin, 0, 1, Qt.AlignLeft)

        grid.addWidget(field_label("account"), 1, 0)
        self.account_combo = QComboBox()
        grid.addWidget(self.account_combo, 1, 1)

        grid.addWidget(field_label("java_args"), 2, 0)
        args_box = QVBoxLayout()
        args_box.setContentsMargins(0, 0, 0, 0)
        args_box.setSpacing(5)
        self.java_edit = QLineEdit()
        args_box.addWidget(self.java_edit)
        hint = QLabel(texts("java_args_hint"))
        hint.setObjectName("muted")
        hint.setWordWrap(True)
        args_box.addWidget(hint)
        grid.addLayout(args_box, 2, 1)

        note = QLabel(texts("settings_note"))
        note.setObjectName("cardText")
        note.setWordWrap(True)
        layout.addWidget(card)
        layout.addWidget(note)

        row = QHBoxLayout()
        row.setContentsMargins(0, 4, 0, 0)
        self.save_button = _button(texts("save"), self._save)
        self.save_button.setObjectName("primary")
        row.addWidget(self.save_button)
        row.addStretch(1)
        layout.addLayout(row)
        layout.addStretch(1)

    def set_instance(self, summary: dict, state: dict) -> None:
        texts = self.host.texts
        self.ram_spin.setValue(max(1, min(16, int(summary.get("ram") or 2))))

        accounts = [account for account in (state.get("accounts") or [])
                    if isinstance(account, dict)]
        active_id = str(state.get("active_account") or "")
        active_name = ""
        for account in accounts:
            if str(account.get("id") or "") == active_id:
                active_name = str(account.get("name") or "")
                break

        self.account_combo.blockSignals(True)
        self.account_combo.clear()
        self.account_combo.addItem(
            texts("account_active", active_name or texts("no_account")), "")
        pinned = str(summary.get("account") or "")
        selected = 0
        for index, account in enumerate(accounts, start=1):
            name = str(account.get("name") or "")
            kind = str(account.get("type") or "")
            self.account_combo.addItem(f"{name} ({kind})" if kind else name,
                                       str(account.get("id") or ""))
            if pinned and str(account.get("id") or "") == pinned:
                selected = index
        self.account_combo.setCurrentIndex(selected)
        self.account_combo.blockSignals(False)

        args = summary.get("java_args") or []
        self.java_edit.setText(" ".join(str(item) for item in args))

    def _save(self) -> None:
        ram = int(self.ram_spin.value())
        account = str(self.account_combo.currentData() or "")
        args = self.java_edit.text().strip()
        backend = self.host.backend

        def work() -> dict:
            messages = []
            backend.set_ram(ram)
            result = backend.set_account(account)
            if not result.get("ok"):
                return {"ok": False, "error": result.get("error")}
            if result.get("message"):
                messages.append(str(result["message"]))
            result = backend.set_java_args(args)
            if not result.get("ok"):
                return {"ok": False, "error": result.get("error")}
            if result.get("message"):
                messages.append(str(result["message"]))
            return {"ok": True, "message": " ".join(messages)}

        self.host.run("settings_save", work)


class Workspace(QWidget):
    """Header plus the page tabs of the selected instance.

    Pages call back into this object for anything the window owns: background
    tasks, notices, opening folders and launching a world.
    """

    PAGES = (
        ("mods", "mods"),
        ("resourcepacks", "resourcepacks"),
        ("shaders", "shaderpacks"),
        ("worlds", "worlds"),
        ("screenshots", "screenshots"),
        ("logs", "logs"),
    )

    def __init__(self, texts, backend, runner, notice, on_play, on_stop,
                 on_open, on_play_world, parent: QWidget | None = None):
        super().__init__(parent)
        self.texts = texts
        self.backend = backend
        self.runner = runner
        self._notice = notice
        self._on_play = on_play
        self._on_stop = on_stop
        self._on_open = on_open
        self._on_play_world = on_play_world
        self.slug = ""
        self._running = False
        self._launching = False

        self._contents_timer = QTimer(self)
        self._contents_timer.setSingleShot(True)
        self._contents_timer.setInterval(260)
        self._contents_timer.timeout.connect(self._load_contents)

        layout = QVBoxLayout(self)
        layout.setContentsMargins(0, 0, 0, 0)
        layout.setSpacing(0)

        header = QFrame()
        header.setObjectName("instanceHeader")
        header_layout = QHBoxLayout(header)
        header_layout.setContentsMargins(22, 16, 22, 16)
        header_layout.setSpacing(14)

        self.icon = ProfileIcon(52)
        header_layout.addWidget(self.icon)

        titles = QVBoxLayout()
        titles.setContentsMargins(0, 0, 0, 0)
        titles.setSpacing(3)
        self.name_label = QLabel("")
        self.name_label.setObjectName("instanceName")
        self.meta_label = QLabel("")
        self.meta_label.setObjectName("instanceMeta")
        titles.addWidget(self.name_label)
        titles.addWidget(self.meta_label)
        header_layout.addLayout(titles)
        header_layout.addStretch(1)

        self.folder_button = _button(texts("folder"),
                                     lambda: self._on_open("game"))
        header_layout.addWidget(self.folder_button)

        self.play_button = QPushButton(texts("play"))
        self.play_button.setObjectName("primary")
        self.play_button.setCursor(Qt.PointingHandCursor)
        self.play_button.setMinimumWidth(112)
        self.play_button.clicked.connect(self._play_clicked)
        header_layout.addWidget(self.play_button)

        layout.addWidget(header)

        self.tabs = QTabWidget()
        self.tabs.setDocumentMode(True)
        self.tabs.setUsesScrollButtons(False)
        self.tabs.tabBar().setExpanding(False)
        self.tabs.tabBar().setFocusPolicy(Qt.NoFocus)
        self.tabs.tabBar().setDrawBase(False)

        self.overview = OverviewPage(texts)
        self.tabs.addTab(self.overview, texts("overview"))

        self.mods_page = ModsPage(self)
        self.packs_page = PacksPage(self, "resourcepacks", "resourcepacks")
        self.shaders_page = PacksPage(self, "shaderpacks", "shaderpacks")
        self.worlds_page = WorldsPage(self)
        self.shots_page = ScreenshotsPage(self)
        self.logs_page = LogsPage(self)
        self.settings_page = SettingsPage(self)

        self.tabs.addTab(self.mods_page, texts("mods"))
        self.tabs.addTab(self.packs_page, texts("resourcepacks"))
        self.tabs.addTab(self.shaders_page, texts("shaders"))
        self.tabs.addTab(self.worlds_page, texts("worlds"))
        self.tabs.addTab(self.shots_page, texts("screenshots"))
        self.tabs.addTab(self.logs_page, texts("logs"))
        self.tabs.addTab(self.settings_page, texts("settings"))

        layout.addWidget(self.tabs, 1)

    # -- callbacks used by the panes --------------------------------------
    def notice(self, text: str) -> None:
        self._notice(str(text))

    def run(self, name: str, func, *args, **kwargs) -> None:
        self.runner.run(name, func, *args, **kwargs)

    def open_folder(self, kind: str, name: str = "") -> None:
        self._on_open(kind, name)

    def play_world(self, world: str) -> None:
        self._on_play_world(world)

    def refresh_contents(self) -> None:
        self._contents_timer.start()

    # -- instance data ----------------------------------------------------
    def set_instance(self, summary: dict, account: str, state: dict) -> None:
        texts = self.texts
        slug = str(summary.get("slug") or "")
        changed = slug != self.slug
        self.slug = slug

        self.name_label.setText(str(summary.get("name") or ""))
        loader = str(summary.get("loader") or "")
        if loader in MODDED_LOADERS:
            label = (f"{summary.get('loader_label') or loader.title()} "
                     f"{summary.get('loader_version') or ''}").strip()
        else:
            label = texts("vanilla")
        meta = f"{label} · {summary.get('base') or summary.get('version') or ''}"
        self.meta_label.setText(meta)
        self.icon.set_icon(pixmap_for(summary.get("_icon_bytes") or b""),
                           str(summary.get("name") or ""))

        self.overview.set_instance(summary, account)
        self.settings_page.set_instance(summary, state)
        self.shots_page.set_folder(os.path.join(str(summary.get("path") or ""),
                                                "screenshots"))

        self._running = slug in (state.get("running") or [])
        self._launching = slug in (state.get("launching_slugs") or [])
        self._apply_run_mode()

        if changed:
            for page in (self.mods_page, self.packs_page, self.shaders_page,
                         self.worlds_page, self.shots_page, self.logs_page):
                page.set_slug(slug)
            self.refresh_contents()

    def set_launching(self, launching: bool) -> None:
        """Flip the Play button to its starting state while a launch runs."""
        self._launching = bool(launching)
        if self._launching:
            self._running = False
        self._apply_run_mode()

    def _apply_run_mode(self) -> None:
        if self._launching:
            text, name = self.texts("starting"), "primary"
        elif self._running:
            text, name = self.texts("stop"), "stop"
        else:
            text, name = self.texts("play"), "primary"
        if self.play_button.text() != text:
            self.play_button.setText(text)
        if self.play_button.objectName() != name:
            self.play_button.setObjectName(name)
            _restyle(self.play_button)

    def _play_clicked(self) -> None:
        if self._launching:
            self.notice(self.texts("already_starting"))
        elif self._running:
            self._on_stop()
        else:
            self._on_play()

    def _load_contents(self) -> None:
        slug = self.slug
        if not slug:
            return
        self.runner.run(f"contents:{slug}", self.backend.contents, slug)

    def set_contents(self, contents: dict) -> None:
        self.mods_page.set_contents(contents)
        self.packs_page.set_contents(contents)
        self.shaders_page.set_contents(contents)
        self.worlds_page.set_contents(contents)
        self.shots_page.set_contents(contents)

    def show_tab(self, index: int) -> None:
        self.tabs.setCurrentIndex(max(0, min(index, self.tabs.count() - 1)))
