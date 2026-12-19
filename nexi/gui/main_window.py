"""The main window of the native workspace.

Layout follows a desktop launcher: instances on the left, the selected build's
workspace on the right (header with Play, then page tabs), and a status bar.
Every piece of data comes from :class:`nexi.gui.backend.Backend`; long calls
run in a :class:`nexi.gui.tasks.TaskRunner` and backend events are drained by a
small poll timer, mirroring how the web page reacts to ``poll()``.
"""

from __future__ import annotations

from PySide6.QtCore import Qt, QTimer
from PySide6.QtGui import QAction, QKeySequence
from PySide6.QtWidgets import (QFrame, QHBoxLayout, QLabel, QLineEdit,
                               QMainWindow, QMessageBox, QPushButton,
                               QStackedWidget, QVBoxLayout, QWidget)

from ..version import VERSION
from .dialogs import NewInstanceDialog
from .pages import MODDED_LOADERS, Workspace
from .tasks import TaskRunner
from .widgets import EmptyState, InstanceList, pixmap_for


class MainWindow(QMainWindow):
    def __init__(self, backend, texts):
        super().__init__()
        self.backend = backend
        self.texts = texts
        self._state: dict = {}
        self._rows: list[dict] = []
        self._slug = ""
        self._syncing = False
        self._dialog: NewInstanceDialog | None = None

        self.runner = TaskRunner(self)
        self.runner.finished.connect(self._on_task)

        self.setWindowTitle(texts("app_title"))
        self.resize(1180, 780)
        self.setMinimumSize(980, 660)

        self._build_menu()
        self._build_central()
        self._build_status()
        self.reload()

        self._poll_timer = QTimer(self)
        self._poll_timer.setInterval(160)
        self._poll_timer.timeout.connect(self._poll)
        self._poll_timer.start()

    # -- construction -----------------------------------------------------
    def _build_menu(self) -> None:
        bar = self.menuBar()
        file_menu = bar.addMenu(self.texts("menu_file"))
        self._action(file_menu, "action_refresh", "F5", self._refresh)
        self._action(file_menu, "action_open_folder", "",
                     lambda: self.backend.open("game"))
        self._action(file_menu, "action_open_log", "",
                     lambda: self.backend.open("launcher_log"))
        file_menu.addSeparator()
        self._action(file_menu, "action_exit", "Ctrl+Q", self.close)

        view_menu = bar.addMenu(self.texts("menu_view"))
        self._action(view_menu, "action_focus_search", "Ctrl+F",
                     self._focus_search)

        help_menu = bar.addMenu(self.texts("menu_help"))
        self._action(help_menu, "action_about", "", self._about)

        self.account_chip = QPushButton(self.texts("no_account"))
        self.account_chip.setObjectName("account")
        self.account_chip.setCursor(Qt.PointingHandCursor)
        self.account_chip.setToolTip(self.texts("accounts_next"))
        self.account_chip.clicked.connect(
            lambda: self._notice(self.texts("accounts_next")))
        bar.setCornerWidget(self.account_chip, Qt.TopRightCorner)

    def _action(self, menu, key: str, shortcut: str, slot) -> QAction:
        action = QAction(self.texts(key), self)
        if shortcut:
            action.setShortcut(QKeySequence(shortcut))
        action.triggered.connect(lambda _=False: slot())
        menu.addAction(action)
        return action

    def _build_central(self) -> None:
        central = QWidget()
        central.setObjectName("workspace")
        layout = QHBoxLayout(central)
        layout.setContentsMargins(0, 0, 0, 0)
        layout.setSpacing(0)
        layout.addWidget(self._build_sidebar())

        self.workspace = Workspace(
            self.texts,
            self.backend,
            self.runner,
            notice=self._notice,
            on_play=self._play,
            on_stop=self._stop,
            on_open=self._open_folder,
            on_play_world=self._play_world,
        )
        self.empty = EmptyState(
            self.texts("no_instances_title"),
            self.texts("no_instances_text"),
            self.texts("add_instance"),
            self._new_instance,
        )
        self.stack = QStackedWidget()
        self.stack.addWidget(self.empty)
        self.stack.addWidget(self.workspace)
        layout.addWidget(self.stack, 1)
        self.setCentralWidget(central)

    def _build_sidebar(self) -> QWidget:
        side = QFrame()
        side.setObjectName("sidebar")
        side.setFixedWidth(300)
        box = QVBoxLayout(side)
        box.setContentsMargins(14, 16, 14, 14)
        box.setSpacing(10)

        head = QHBoxLayout()
        head.setContentsMargins(2, 0, 2, 0)
        title = QLabel(self.texts("instances"))
        title.setObjectName("paneTitle")
        self.count_label = QLabel("0")
        self.count_label.setObjectName("paneCount")
        head.addWidget(title)
        head.addStretch(1)
        head.addWidget(self.count_label)
        box.addLayout(head)

        self.search = QLineEdit()
        self.search.setObjectName("search")
        self.search.setPlaceholderText(self.texts("search"))
        self.search.setClearButtonEnabled(True)
        self.search.textChanged.connect(self._filter)
        box.addWidget(self.search)

        self.no_match = QLabel(self.texts("no_match"))
        self.no_match.setObjectName("paneHint")
        self.no_match.hide()
        box.addWidget(self.no_match)

        self.list = InstanceList()
        self.list.currentItemChanged.connect(self._on_current)
        box.addWidget(self.list, 1)

        footer = QHBoxLayout()
        footer.setSpacing(8)
        self.add_button = QPushButton(self.texts("add_instance"))
        self.add_button.setObjectName("primary")
        self.add_button.setCursor(Qt.PointingHandCursor)
        self.add_button.clicked.connect(self._new_instance)
        self.import_button = QPushButton(self.texts("import_instance"))
        self.import_button.setCursor(Qt.PointingHandCursor)
        self.import_button.clicked.connect(self._import_instance)
        footer.addWidget(self.add_button, 1)
        footer.addWidget(self.import_button)
        box.addLayout(footer)
        return side

    def _build_status(self) -> None:
        bar = self.statusBar()
        bar.setSizeGripEnabled(False)
        note = QLabel(self.texts("native_note"))
        bar.addPermanentWidget(note)
        bar.showMessage(self.texts("status_ready"))

    # -- data -------------------------------------------------------------
    def _refresh(self) -> None:
        self.reload()
        self._notice(self.texts("status_ready"), 2500)

    def reload(self, prefer: str | None = None) -> None:
        state = self.backend.state()
        self._state = state
        instances = [item for item in (state.get("instances") or [])
                     if isinstance(item, dict)]
        self._rows = [self._make_row(item, state) for item in instances]
        self.list.set_rows(self._rows)
        self.count_label.setText(self.texts("count", len(self._rows)))
        self._update_account(state)
        self._filter(self.search.text())

        if not self._rows:
            self._slug = ""
            self.stack.setCurrentWidget(self.empty)
            return

        slugs = {row["slug"] for row in self._rows}
        wanted = prefer or self._slug
        if wanted not in slugs:
            wanted = str(state.get("selected") or "")
        if wanted not in slugs:
            wanted = self._rows[0]["slug"]
        self._show(wanted, persist=False)

    def _make_row(self, item: dict, state: dict) -> dict:
        loader = str(item.get("loader") or "")
        if loader in MODDED_LOADERS:
            label = str(item.get("loader_label") or loader.title())
        else:
            label = self.texts("vanilla")
        base = str(item.get("base") or item.get("version") or "")
        running = item.get("slug") in (state.get("running") or [])
        return {
            "slug": str(item.get("slug") or ""),
            "name": str(item.get("name") or ""),
            "subtitle": f"{label} {base}".strip(),
            "pixmap": pixmap_for(self.backend.icon(item.get("icon") or "")),
            "running": running,
        }

    def _summary(self, state: dict, slug: str) -> dict | None:
        if state.get("selected") == slug:
            active = state.get("instance")
            if isinstance(active, dict) and active.get("slug") == slug:
                return active
        for item in state.get("instances") or []:
            if isinstance(item, dict) and item.get("slug") == slug:
                return item
        return None

    def _account_label(self, state: dict, summary: dict) -> str:
        wanted = str(summary.get("account") or "")
        wanted = wanted or str(state.get("active_account") or "")
        for account in state.get("accounts") or []:
            if isinstance(account, dict) and account.get("id") == wanted:
                return str(account.get("name") or "")
        return ""

    def _update_account(self, state: dict) -> None:
        label = ""
        active = str(state.get("active_account") or "")
        for account in state.get("accounts") or []:
            if isinstance(account, dict) and account.get("id") == active:
                label = str(account.get("name") or "")
                break
        self.account_chip.setText(label or self.texts("no_account"))

    # -- interaction ------------------------------------------------------
    def _show(self, slug: str, persist: bool) -> None:
        self._syncing = True
        self.list.select_slug(slug)
        self._syncing = False

        if persist:
            state = self.backend.select(slug)
            if state:
                self._state = state
                self._update_account(state)

        summary = self._summary(self._state, slug)
        if summary is None:
            self._slug = ""
            self.stack.setCurrentWidget(self.empty)
            return

        summary = dict(summary)
        summary["_icon_bytes"] = self.backend.icon(summary.get("icon") or "")
        self._slug = slug
        self.workspace.set_instance(
            summary, self._account_label(self._state, summary), self._state)
        self.stack.setCurrentWidget(self.workspace)

    def _on_current(self, current, _previous) -> None:
        if self._syncing or current is None:
            return
        row = current.data(Qt.UserRole) or {}
        slug = str(row.get("slug") or "")
        if not slug or slug == self._slug:
            return
        self._show(slug, persist=True)

    def _filter(self, text: str) -> None:
        visible = self.list.apply_filter(text)
        self.no_match.setVisible(self.list.count() > 0 and visible == 0)

    # -- launching --------------------------------------------------------
    def _play(self, world: str = "") -> None:
        if not self._slug:
            return
        self.workspace.set_launching(True)
        self._notice(self.texts("starting"))
        self.runner.run("play", self.backend.play, str(world or ""), "")

    def _play_world(self, world: str) -> None:
        self._play(world)

    def _stop(self) -> None:
        self.runner.run("stop", self.backend.stop)

    # -- creating and importing ------------------------------------------
    def _new_instance(self) -> None:
        if self._dialog is not None:
            self._dialog.raise_()
            self._dialog.activateWindow()
            return
        dialog = NewInstanceDialog(self.texts, self.backend, self.runner, self)
        self._dialog = dialog
        dialog.exec()
        self._dialog = None
        if dialog.created:
            self.reload()

    def _import_instance(self) -> None:
        picked = self.backend.pick_modpack()
        if picked.get("cancelled"):
            return
        if not picked.get("ok") or not picked.get("path"):
            self._notice(str(picked.get("error") or self.texts("next_step")))
            return
        self._notice(self.texts("importing"))
        self.runner.run("import", self.backend.import_modpack,
                        str(picked["path"]))

    # -- backend events ---------------------------------------------------
    def _poll(self) -> None:
        try:
            data = self.backend.poll()
        except Exception:  # noqa: BLE001 - keep the window alive
            return
        for event in data.get("events") or []:
            if isinstance(event, dict):
                self._on_event(event)

    def _on_event(self, event: dict) -> None:
        kind = str(event.get("t") or "")
        if kind == "log":
            if str(event.get("channel") or "") == "create":
                if self._dialog is not None:
                    self._dialog.handle_event(event)
                else:
                    line = str(event.get("line") or "")
                    if line:
                        self._notice(line, 0)
            return
        if kind == "progress":
            if self._dialog is not None:
                self._dialog.handle_event(event)
            return
        if kind == "refresh":
            self.reload(prefer=str(event.get("select") or "") or None)
            return
        if kind == "status":
            text = str(event.get("text") or "")
            if text and str(event.get("screen") or "") in (
                    "create", "import", "mods", "profiles"):
                self._notice(text)
            return
        if kind == "play":
            slug = str(event.get("slug") or "")
            ok = bool(event.get("ok"))
            if not ok:
                if slug == self._slug:
                    self.workspace.set_launching(False)
                self._notice(str(event.get("message")
                                 or event.get("error") or ""))
            elif event.get("starting"):
                if slug == self._slug:
                    self.workspace.set_launching(True)
                self._notice(str(event.get("message")
                                 or self.texts("starting")))
            else:
                self.reload()
                if event.get("message"):
                    self._notice(str(event["message"]))
            return
        if kind == "gameproc":
            self.reload()
            message = str(event.get("message") or "")
            if message:
                self._notice(message)
            return

    def _on_task(self, name: str, result) -> None:
        name = str(name)
        result = result if isinstance(result, dict) else {}
        if self._dialog is not None and (
                name in ("versions", "create") or name.startswith("builds:")):
            self._dialog.handle_task(name, result)
            if name == "create":
                if result.get("ok"):
                    self._notice(str(result.get("message") or ""))
                    self.reload()
                elif result.get("cancelled"):
                    self._notice(self.texts("cancelled"))
                else:
                    self._notice(str(result.get("error") or ""))
            return

        if name == "play":
            if not result.get("ok"):
                if self._slug:
                    self.workspace.set_launching(False)
                self._notice(str(result.get("error") or ""))
            else:
                self._notice(str(result.get("message") or ""))
            self.reload()
        elif name == "stop":
            message = str(result.get("message") or result.get("error") or "")
            if message:
                self._notice(message)
            self.reload()
        elif name == "import":
            if result.get("ok"):
                self._notice(str(result.get("message") or ""))
            elif result.get("cancelled"):
                self._notice(self.texts("cancelled"))
            else:
                self._notice(str(result.get("error") or ""))
            self.reload()
        elif name.startswith("contents:"):
            slug = name.split(":", 1)[1]
            if self.workspace.slug == slug:
                if result.get("ok"):
                    self.workspace.set_contents(result)
                else:
                    self._notice(str(result.get("error") or ""))
        elif name == "mods_toggle":
            if not result.get("ok"):
                self._notice(str(result.get("error") or ""))
            elif result.get("message"):
                self._notice(str(result["message"]))
            self.workspace.refresh_contents()
        elif name == "mods_uninstall":
            if result.get("ok"):
                self._notice(str(result.get("message") or ""))
            else:
                self._notice(str(result.get("error") or ""))
            self.workspace.refresh_contents()
        elif name == "settings_save":
            if result.get("ok"):
                self._notice(str(result.get("message") or self.texts("saved")))
                self.reload()
            else:
                self._notice(str(result.get("error") or ""))

    # -- folders ----------------------------------------------------------
    def _open_folder(self, kind: str, name: str = "") -> None:
        if name:
            result = self.backend.open_item(kind, name)
        elif kind == "game":
            self.backend.open("game")
            return
        else:
            result = self.backend.open_folder(kind)
        if not result.get("ok"):
            self._notice(str(result.get("error") or self.texts("next_step")))

    # -- misc -------------------------------------------------------------
    def _focus_search(self) -> None:
        self.search.setFocus()
        self.search.selectAll()

    def _notice(self, text: str, timeout: int = 6000) -> None:
        self.statusBar().showMessage(str(text), timeout)

    def _about(self) -> None:
        QMessageBox.about(self, self.texts("about_title"),
                          self.texts("about_text", VERSION))

    def closeEvent(self, event):  # noqa: N802 - Qt API
        self._poll_timer.stop()
        self.runner.shutdown()
        super().closeEvent(event)
