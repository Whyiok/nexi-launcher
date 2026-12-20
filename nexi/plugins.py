"""Plugin discovery and loading.

A plugin is a folder inside the launcher's ``plugins`` directory.  The folder
must contain a ``plugin.json`` manifest; everything else (the optional Python
module and the optional page script) is referenced from there.

The plugin model is deliberately simple: trusted code, loaded from disk.

* ``plugin.py`` runs inside the launcher process.  It can register named
  actions that the page calls through ``plugins_call``.
* ``ui.js`` runs inside the launcher page and draws the plugin's panel (or
  hooks launcher events).

A bad or half-written plugin must never stop the launcher: every load step is
isolated and the error is reported in the Plugins card instead.
"""

from __future__ import annotations

import base64
import importlib.util
import json
import os
import re
import shutil
import sys
import threading
import uuid
from pathlib import Path

from . import config, secret_store
from .logging_setup import log
from .util import _read_json, atomic_write_text
try:  # Rust port lives in nexi_native.pyd; the Python code below is the fallback.
    import json as _json
    from . import nexi_native as _native
except ImportError:  # pragma: no cover - extension not built
    _native = None


def _native_call(name, *args):
    """Call a Rust helper, returning None when it is unavailable or fails."""
    if _native is None:
        return None
    func = getattr(_native, name, None)
    if func is None:
        return None
    try:
        return func(*args)
    except Exception:  # noqa: BLE001 - fall back to the Python implementation
        return None


def _json_dumps(value):
    """Serialize *value* for a native call; None when it is not JSON-safe."""
    try:
        return json.dumps(value, ensure_ascii=False)
    except (TypeError, ValueError):
        return None


def _path_fields(entry):
    """Turn the native manifest's path fields back into ``pathlib.Path``."""
    for key in ("_folder", "_python", "_ui", "_avatar"):
        value = entry.get(key)
        entry[key] = Path(value) if isinstance(value, str) else None
    return entry


API_VERSION = 1
MANIFEST_NAME = "plugin.json"
MANIFEST_MAX_BYTES = 256 * 1024
SCRIPT_MAX_BYTES = 2 * 1024 * 1024
ID_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{1,63}$")
ACTION_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{0,63}$")

DEFAULT_STATE = config.DATA_DIR / "plugins.json"
DEFAULT_DIR = config.DATA_DIR / "plugins"
DEFAULT_AVATARS = config.DATA_DIR / "plugin-avatars"

AVATAR_SUFFIXES = {".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"}
AVATAR_MAX_BYTES = 4 * 1024 * 1024


def default_plugins_dir() -> Path:
    """Folder plugins are read from; ``NEXI_PLUGINS_DIR`` overrides it."""
    override = os.environ.get("NEXI_PLUGINS_DIR", "").strip()
    if override:
        return Path(override).expanduser()
    return DEFAULT_DIR


def default_builtin_dir() -> Path:
    """Folder with the plugins that ship inside the launcher.

    It sits with the app (or the checkout), not in the user's plugin folder,
    so a bundled plugin cannot be removed, replaced or lost by accident. The
    frozen builds unpack their data into ``sys._MEIPASS``.
    """
    override = os.environ.get("NEXI_BUILTIN_PLUGINS_DIR", "").strip()
    if override:
        return Path(override).expanduser()
    if getattr(sys, "_MEIPASS", None):
        base = Path(sys._MEIPASS)
    elif getattr(sys, "frozen", False):
        base = Path(sys.executable).resolve().parent
    else:
        base = Path(__file__).resolve().parent.parent
    return base / "builtin_plugins"


def default_optional_dir() -> Path:
    """Folder with plugins the launcher ships but leaves off by default.

    The launcher copies them into the user's plugin folder on first start and
    records them as disabled, so they can be enabled or removed like any other
    plugin. The files stay outside ``builtin_plugins`` because bundled plugins
    are always present and cannot be deleted.
    """
    override = os.environ.get("NEXI_OPTIONAL_PLUGINS_DIR", "").strip()
    if override:
        return Path(override).expanduser()
    if getattr(sys, "_MEIPASS", None):
        base = Path(sys._MEIPASS)
    elif getattr(sys, "frozen", False):
        base = Path(sys.executable).resolve().parent
    else:
        base = Path(__file__).resolve().parent.parent
    return base / "assets" / "optional_plugins"


def _inside(folder: Path, value) -> Path | None:
    """Resolve a manifest-relative path and keep it inside *folder*."""
    found = _native_call("plugins_inside", str(folder),
                         value if isinstance(value, str) else None)
    if found is not None:
        return Path(found)
    if not isinstance(value, str) or not value.strip():
        return None
    raw = value.strip().replace("\\", "/")
    if raw.startswith("/") or ".." in raw.split("/"):
        return None
    try:
        root = folder.resolve()
        target = (folder / raw).resolve()
        if target == root or not target.is_relative_to(root):
            return None
        return target
    except (OSError, ValueError):
        return None


def _text(value, limit=200) -> str:
    found = _native_call("plugins_text", "" if not value else str(value),
                         int(limit))
    if found is not None:
        return found
    return str(value or "").strip()[:limit]


def _image_data_url(path) -> str:
    """Inline data URL for a plugin avatar; avatars are small enough."""
    found = _native_call("plugins_image_data_url",
                         str(path) if path is not None else None)
    if found is not None:
        return found
    if path is None:
        return ""
    try:
        path = Path(path)
        if path.suffix.lower() not in AVATAR_SUFFIXES:
            return ""
        if not path.is_file() or path.stat().st_size > AVATAR_MAX_BYTES:
            return ""
        raw = path.read_bytes()
    except OSError:
        return ""
    suffix = path.suffix.lower()
    mime = "image/jpeg" if suffix in (".jpg", ".jpeg") else f"image/{suffix[1:]}"
    return f"data:{mime};base64," + base64.b64encode(raw).decode("ascii")


I18N_KEY_MAX = 300
I18N_TEXT_MAX = 800
I18N_ENTRIES_MAX = 500


def _read_i18n(raw) -> dict:
    """Validate the manifest's optional ``i18n`` block.

    Shape: ``{"ru": {"English text": "Русский текст"}}``. Only string keys
    and values are kept, so a malformed entry is ignored instead of failing
    the whole plugin.
    """
    found = {}
    encoded = _json_dumps(raw)
    if encoded is not None:
        encoded = _native_call("plugins_read_i18n", encoded)
    if encoded is not None:
        data = _json.loads(encoded)
        return data if isinstance(data, dict) else {}
    if not isinstance(raw, dict):
        return found
    for code, table in raw.items():
        if not isinstance(code, str) or not re.fullmatch(r"[A-Za-z]{2,8}", code):
            continue
        if not isinstance(table, dict):
            continue
        clean = {}
        for key, value in list(table.items())[:I18N_ENTRIES_MAX]:
            if not isinstance(key, str) or not isinstance(value, str):
                continue
            key = " ".join(key.split())[:I18N_KEY_MAX]
            value = value[:I18N_TEXT_MAX]
            if key and value:
                clean[key] = value
        if clean:
            found[code.lower()] = clean
    return found


class PluginContext:
    """The object handed to a Python plugin's ``setup(api)`` function."""

    def __init__(self, manager: "PluginManager", manifest: dict):
        self._manager = manager
        self.manifest = dict(manifest)
        self.id = manifest["id"]
        self.name = manifest["name"]
        self.version = manifest["version"]
        self.folder = Path(manifest.get("_folder")
                           or manager.root / manifest["folder"])

    @property
    def data_dir(self) -> Path:
        """A private, writable folder for this plugin (created on demand)."""
        if self.manifest.get("builtin"):
            return self._manager.builtin_data_dir(self.id, self.folder)
        path = self.folder / "data"
        path.mkdir(parents=True, exist_ok=True)
        return path

    @property
    def launcher_dir(self) -> Path:
        return config.DATA_DIR

    @property
    def launcher(self):
        """The launcher bridge itself (plugins run as trusted code).

        Useful when a plugin needs more than the helpers below, for example
        ``api.launcher.state()`` or another bridge method that is not wrapped
        here. Everything the page can call on ``window.pywebview.api`` is
        available through this object as well.
        """
        return self._manager.host

    def log(self, message):
        log.info("[plugin %s] %s", self.id, str(message)[:4000])

    def status(self, text, error=False):
        """Show a line in the launcher's status bar / toast area."""
        self._manager.host._event(
            "status", screen="", text=str(text), error=bool(error))

    def event(self, kind, data=None):
        """Send a custom event to this plugin's page script."""
        self._manager.host._event(
            "plugin", plugin=self.id, event=str(kind or "event"),
            data=data if isinstance(data, dict) else {"value": data})

    def state(self):
        """A snapshot of the launcher state (profiles, accounts, settings)."""
        return self._manager.host.state()

    def register_action(self, name, func, description=""):
        """Expose ``func(payload)`` to the page as a plugin action."""
        name = str(name or "").strip()
        valid = _native_call("plugins_valid_action", name)
        if valid is None:
            valid = bool(ACTION_RE.match(name))
        if not valid:
            raise ValueError(
                "Action names use lower-case letters, digits, dots, dashes "
                "and underscores.")
        if not callable(func):
            raise TypeError("A plugin action must be callable.")
        self._manager._register_action(self.id, name, func,
                                       _text(description, 300))

    def register_account_type(self, kind, label=""):
        """Declare an account type this plugin handles (for example a custom
        provider).

        The type becomes part of the account store, so accounts survive a
        restart, and the Settings account list shows *label* next to them.
        """
        self._manager._register_account_type(self.id, kind, label)

    def register_auth_provider(self, func, description=""):
        """Register a callable that turns a stored account into a launch.

        ``func(account, instance)`` receives a copy of the account entry and
        the selected profile (or ``None``). It returns either ``None`` (this
        plugin does not handle that account) or a dictionary ready for the
        launcher's command builder::

            {"name": "...", "uuid": "...", "token": "...",
             "kind": "custom" | "microsoft",
             "authlib": "path/to/authlib-injector.jar"}   # optional

        Raising an exception stops the launch and shows its message, which is
        the right way to report an expired or rejected session.
        """
        self._manager._register_auth_provider(
            self.id, func, _text(description, 300))

    def add_account(self, account):
        """Store an account and make it active; returns the stored entry.

        Intended for plugins that own an account type. The entry is written
        to ``accounts.json`` exactly like a built-in account, so Settings can
        select and remove it.
        """
        host = self._manager.host
        entry = dict(account or {})
        if not entry.get("type"):
            raise ValueError("An account needs a type.")
        with host._lock:
            stored = host._upsert_account(entry)
            if stored.get("type") == "offline":
                host.player = str(stored.get("name") or host.player)
            host._save()
        host._event("refresh")
        return dict(stored)


def _read_account_types(raw) -> list:
    """Validate the manifest's optional ``account_types`` block.

    Each entry is ``{"id": "example", "label": "Example",
    "secret_fields": ["access_token"]}``. A bad entry is ignored instead of
    invalidating the whole plugin: account storage is not worth breaking a
    panel over.
    """
    encoded = _json_dumps(raw)
    if encoded is not None:
        encoded = _native_call("plugins_read_account_types", encoded)
    if encoded is not None:
        data = _json.loads(encoded)
        return data if isinstance(data, list) else []
    if not isinstance(raw, list):
        return []
    found = []
    for item in raw[:8]:
        if not isinstance(item, dict):
            continue
        kind = _text(item.get("id"), 32).lower()
        if not re.fullmatch(r"[a-z0-9][a-z0-9._-]{1,31}", kind):
            continue
        secrets = item.get("secret_fields")
        secrets = [str(field) for field in secrets
                   if isinstance(field, str)
                   and re.fullmatch(r"[a-z0-9_]{1,32}", field)] \
            if isinstance(secrets, list) else []
        found.append({"id": kind, "label": _text(item.get("label"), 40),
                      "secret_fields": secrets[:8]})
    return found


class PluginManager:
    """Discovers, loads, unloads and calls plugins."""

    def __init__(self, host, root=None, state_path=None, builtin_root=None,
                 avatars_root=None, optional_root=None):
        self.host = host
        self.root = Path(root) if root else default_plugins_dir()
        self.builtin_root = (Path(builtin_root) if builtin_root
                             else default_builtin_dir())
        self.optional_root = (Path(optional_root) if optional_root
                              else default_optional_dir())
        self.state_path = (Path(state_path) if state_path
                           else DEFAULT_STATE)
        self.avatars_root = (Path(avatars_root) if avatars_root
                             else DEFAULT_AVATARS)
        self._lock = threading.RLock()
        self._manifests = {}
        self._modules = {}
        self._contexts = {}
        self._actions = {}
        self._account_types = {}
        self._auth_providers = []
        self._errors = {}
        self._disabled = None

    # ------------------------------------------------------------- storage
    def ensure_dir(self) -> Path:
        try:
            self.root.mkdir(parents=True, exist_ok=True)
        except OSError as exc:
            log.warning("plugins: could not create %s: %s", self.root, exc)
        return self.root

    def _disabled_ids(self) -> set:
        if self._disabled is not None:
            return set(self._disabled)
        encoded = _native_call("plugins_disabled_ids", str(self.state_path))
        if encoded is not None:
            self._disabled = {item for item in _json.loads(encoded)
                              if isinstance(item, str)}
            return set(self._disabled)
        data = _read_json(self.state_path)
        raw = data.get("disabled") if isinstance(data, dict) else None
        self._disabled = ({str(item) for item in raw if isinstance(item, str)}
                          if isinstance(raw, list) else set())
        return set(self._disabled)

    def _write_disabled(self, disabled):
        self._disabled = set(disabled)
        if _native_call("plugins_write_disabled", str(self.state_path),
                        _json.dumps(sorted(self._disabled))):
            return
        data = self._state()
        data["disabled"] = sorted(self._disabled)
        self._write_state(data)

    def _state(self) -> dict:
        data = _read_json(self.state_path)
        return data if isinstance(data, dict) else {}

    def _write_state(self, data: dict):
        try:
            atomic_write_text(self.state_path, json.dumps(data, indent=2))
        except OSError as exc:
            log.warning("plugins: could not save %s: %s",
                        self.state_path, exc)

    def _install_optional(self):
        """Copy optional plugins into the user's folder, switched off once.

        A plugin is installed only the first time it is seen: the state file
        remembers ids, so a plugin the user deleted or replaced is not put back
        on every start.
        """
        installed = _native_call("plugins_install_optional",
                                 str(self.optional_root), str(self.root),
                                 str(self.state_path))
        if installed is not None:
            self._disabled = None
            return
        if not self.optional_root.is_dir():
            return
        state = self._state()
        installed = {str(item) for item in state.get("optional_installed") or []
                     if isinstance(item, str)}
        disabled = self._disabled_ids()
        # A renamed folder must not create a second copy of a plugin the user
        # already has: match by manifest id, not by folder name.
        existing = set()
        try:
            for entry in self.root.iterdir():
                if not entry.is_dir():
                    continue
                current = self._read_manifest(entry)
                if current and current.get("valid"):
                    existing.add(current["id"])
        except OSError:
            pass
        changed = False
        for folder in sorted(self.optional_root.iterdir()):
            if not folder.is_dir():
                continue
            manifest = self._read_manifest(folder)
            if not manifest or not manifest.get("valid"):
                continue
            ident = manifest["id"]
            if ident in installed or ident in existing:
                if ident not in installed:
                    installed.add(ident)
                    changed = True
                continue
            target = self.root / folder.name
            if not target.exists():
                try:
                    shutil.copytree(folder, target)
                except OSError:
                    log.exception("plugins: could not install optional %s",
                                  ident)
                    continue
                disabled.add(ident)
                log.info("plugins: installed optional plugin %s (disabled)",
                         ident)
            installed.add(ident)
            changed = True
        if changed:
            self._disabled = disabled
            state["disabled"] = sorted(disabled)
            state["optional_installed"] = sorted(installed)
            self._write_state(state)

    # ------------------------------------------------------------ discovery
    def _scan(self, folder: Path) -> list:
        """Manifests inside one plugin folder, sorted by folder name."""
        encoded = _native_call("plugins_scan", str(folder))
        if encoded is not None:
            return [_path_fields(item) for item in _json.loads(encoded)
                    if isinstance(item, dict)]
        if not folder.is_dir():
            return []
        try:
            entries = sorted(
                (entry for entry in folder.iterdir()
                 if entry.is_dir() and not entry.name.startswith(".")),
                key=lambda entry: entry.name.casefold())
        except OSError as exc:
            log.warning("plugins: could not list %s: %s", folder, exc)
            return []
        manifests = []
        for entry in entries:
            manifest = self._read_manifest(entry)
            if manifest is not None:
                manifests.append(manifest)
        return manifests

    def _register_declared_types(self, found: dict):
        for ident, manifest in found.items():
            if not manifest.get("valid"):
                continue
            for item in manifest.get("account_types") or []:
                self._register_account_type(
                    ident, item.get("id"), item.get("label", ""))
                if item.get("secret_fields"):
                    secret_store.register_account_secrets(
                        item.get("id"), item.get("secret_fields"))

    def discover(self) -> dict:
        """Read every manifest without importing plugin code.

        The bundled plugins are read first: when a user folder claims one of
        their ids, the bundled copy wins and the stray folder is ignored.
        """
        found = {}
        encoded = _native_call("plugins_discover", str(self.root),
                               str(self.builtin_root), str(self.optional_root),
                               str(self.state_path))
        if encoded is not None:
            self._disabled = None
            for manifest in _json.loads(encoded):
                if not isinstance(manifest, dict):
                    continue
                _path_fields(manifest)
                key = manifest.get("id") or f"?{manifest.get('folder')}"
                found[key] = manifest
            self._manifests = found
            self._register_declared_types(found)
            return found
        self.ensure_dir()
        self._install_optional()
        for root, builtin in ((self.builtin_root, True), (self.root, False)):
            for manifest in self._scan(root):
                manifest["builtin"] = builtin
                key = manifest["id"] or f"?{manifest['folder']}"
                if key in found:
                    if builtin and not found[key].get("builtin"):
                        found[key] = manifest
                    elif not builtin and found[key].get("builtin"):
                        log.warning(
                            "plugins: %s ships with the launcher; the copy in "
                            "%s is ignored", key, manifest.get("_folder"))
                    continue
                found[key] = manifest
        self._manifests = found
        self._register_declared_types(found)
        return found

    def _read_manifest(self, folder: Path) -> dict | None:
        encoded = _native_call("plugins_read_manifest", str(folder))
        if encoded is not None:
            entry = _json.loads(encoded)
            return _path_fields(entry) if isinstance(entry, dict) else None
        path = folder / MANIFEST_NAME
        if not path.is_file():
            return None
        entry = {
            "id": "", "name": folder.name[:80], "version": "",
            "description": "", "author": "", "homepage": "",
            "api": API_VERSION, "folder": folder.name, "valid": False,
            "error": "", "builtin": False,
            "i18n": {}, "_folder": folder,
            "_python": None, "_ui": None, "_avatar": None,
        }
        try:
            if path.stat().st_size > MANIFEST_MAX_BYTES:
                entry["error"] = "The manifest is too large."
                return entry
            data = json.loads(path.read_text(encoding="utf-8-sig"))
        except (OSError, ValueError, json.JSONDecodeError) as exc:
            entry["error"] = f"Could not read plugin.json: {exc}"
            return entry
        if not isinstance(data, dict):
            entry["error"] = "plugin.json must contain an object."
            return entry
        ident = _text(data.get("id"), 64).lower()
        if not ID_RE.match(ident):
            entry["error"] = ("The id must be 2-64 characters: lower-case "
                              "letters, digits, dots, dashes or underscores.")
            return entry
        entry["id"] = ident
        entry["name"] = _text(data.get("name"), 80) or folder.name
        entry["version"] = _text(data.get("version"), 40)
        entry["description"] = _text(data.get("description"), 600)
        entry["author"] = _text(data.get("author"), 120)
        entry["homepage"] = _text(data.get("homepage"), 300)
        try:
            api = int(data.get("api", API_VERSION) or API_VERSION)
        except (TypeError, ValueError):
            api = -1
        entry["api"] = api
        if api != API_VERSION:
            entry["error"] = (f"Requires plugin API {api}; this launcher "
                              f"supports {API_VERSION}.")
            return entry
        python = data.get("python")
        if python is None and (folder / "plugin.py").is_file():
            python = "plugin.py"
        if python is not None:
            target = _inside(folder, python)
            if target is None or not target.is_file():
                entry["error"] = "The Python entry point was not found."
                return entry
            entry["_python"] = target
        ui = data.get("ui")
        if ui is not None:
            target = _inside(folder, ui)
            if target is None or not target.is_file():
                entry["error"] = "The UI script was not found."
                return entry
            entry["_ui"] = target
        avatar = data.get("avatar")
        if avatar is not None:
            target = _inside(folder, avatar)
            if target is None or not target.is_file():
                entry["error"] = "The avatar image was not found."
                return entry
            if target.suffix.lower() not in AVATAR_SUFFIXES:
                entry["error"] = (
                    "The avatar must be a PNG, JPG, WEBP, GIF or BMP image.")
                return entry
            entry["_avatar"] = target
        panel = data.get("panel")
        panel = panel if isinstance(panel, dict) else {}
        entry["panel"] = {
            "title": _text(panel.get("title"), 80) or entry["name"],
            "subtitle": _text(panel.get("subtitle"), 200),
        }
        entry["account_types"] = _read_account_types(data.get("account_types"))
        entry["i18n"] = _read_i18n(data.get("i18n"))
        entry["valid"] = True
        return entry

    # --------------------------------------------------------------- loading
    def _public(self, manifest: dict) -> dict:
        ident = manifest.get("id") or ""
        payload = dict(manifest)
        for key in ("_folder", "_python", "_ui", "_avatar"):
            value = payload.get(key)
            payload[key] = str(value) if value is not None else None
        actions = {name: (details.get("description") or "")
                   for name, details in (self._actions.get(ident) or {}).items()}
        encoded = _json_dumps(payload)
        encoded = None if encoded is None else _native_call(
            "plugins_public", encoded, _json.dumps(sorted(self._disabled_ids())),
            _json.dumps(actions), self._errors.get(ident) or "")
        if encoded is not None:
            entry = _json.loads(encoded)
            if isinstance(entry, dict):
                return entry
        entry = {
            "id": ident,
            "name": manifest.get("name") or manifest.get("folder") or "",
            "version": manifest.get("version") or "",
            "description": manifest.get("description") or "",
            "author": manifest.get("author") or "",
            "homepage": manifest.get("homepage") or "",
            "api": manifest.get("api", API_VERSION),
            "folder": manifest.get("folder") or "",
            "path": str(manifest.get("_folder") or ""),
            "valid": bool(manifest.get("valid")),
            "builtin": bool(manifest.get("builtin")),
            "enabled": False,
            "has_ui": bool(manifest.get("_ui")),
            "has_python": bool(manifest.get("_python")),
            "panel": dict(manifest.get("panel") or {}),
            "avatar": self._avatar_data_url(manifest),
            "i18n": dict(manifest.get("i18n") or {}),
            "account_types": [
                {"id": item.get("id"), "label": item.get("label") or ""}
                for item in (manifest.get("account_types") or [])],
            "actions": [],
            "error": manifest.get("error") or "",
        }
        if ident:
            entry["enabled"] = bool(entry["valid"]) and (
                ident not in self._disabled_ids())
            if entry["enabled"]:
                actions = self._actions.get(ident) or {}
                entry["actions"] = [
                    {"name": name,
                     "description": (details.get("description") or "")}
                    for name, details in sorted(actions.items())]
            entry["error"] = self._errors.get(ident) or entry["error"]
        return entry

    # --------------------------------------------------------------- avatars
    def _avatar_data_url(self, manifest) -> str:
        """Only the image a plugin ships in its own folder is used.

        The launcher has no avatar picker: the manifest field is the single
        source, so third-party plugins cannot dress up their tile from user
        files.
        """
        return _image_data_url(manifest.get("_avatar"))

    def _remove_avatar_files(self, ident):
        """Drop avatar images older launcher versions copied to the data dir."""
        if _native_call("plugins_remove_avatar_files", str(self.avatars_root),
                        str(ident)) is not None:
            return
        try:
            for old in self.avatars_root.glob(f"{ident}.*"):
                if old.is_file() and old.suffix.lower() in AVATAR_SUFFIXES:
                    old.unlink(missing_ok=True)
        except OSError as exc:
            log.warning("plugins: could not remove the avatar of %s: %s",
                        ident, exc)

    def payload(self) -> dict:
        with self._lock:
            self.ensure_dir()
            if not self._manifests:
                self.discover()
            plugins = [self._public(manifest)
                       for manifest in self._manifests.values()]
            plugins.sort(key=lambda item: (not item["valid"],
                                           item["name"].casefold(),
                                           item["folder"].casefold()))
            enabled = sum(1 for item in plugins if item["enabled"])
            return {"ok": True, "folder": str(self.root),
                    "builtin_folder": str(self.builtin_root),
                    "api": API_VERSION, "plugins": plugins,
                    "count": len(plugins), "enabled": enabled}

    def folder_for(self, plugin_id) -> Path | None:
        """Folder of one installed plugin, bundled or user-installed."""
        ident = str(plugin_id or "").strip()
        with self._lock:
            if not self._manifests:
                self.discover()
            manifest = self._manifests.get(ident)
            if manifest is None:
                manifest = next(
                    (item for item in self._manifests.values()
                     if item.get("folder") == ident), None)
            return manifest.get("_folder") if manifest is not None else None

    def builtin_data_dir(self, ident, folder=None) -> Path:
        """Per-user data folder for a bundled plugin.

        Bundled plugins live with the app, which may sit in a read-only place,
        so their settings, chats and keys stay in the launcher's data folder.
        A ``data`` folder kept inside the plugin by older versions is copied
        over once.
        """
        found = _native_call("plugins_builtin_data_dir", str(config.DATA_DIR),
                             str(ident),
                             str(folder) if folder is not None else None)
        if found is not None:
            return Path(found)
        target = config.DATA_DIR / "plugin-data" / ident
        try:
            if not target.exists() and folder is not None:
                legacy = Path(folder) / "data"
                if legacy.is_dir():
                    shutil.copytree(legacy, target)
                    log.info("plugins: moved %s data to %s", ident, target)
            target.mkdir(parents=True, exist_ok=True)
        except OSError as exc:
            log.warning("plugins: could not prepare the data folder for %s: %s",
                        ident, exc)
        return target

    def load_enabled(self):
        with self._lock:
            if not self._manifests:
                self.discover()
            disabled = self._disabled_ids()
            for ident, manifest in self._manifests.items():
                if not manifest["valid"] or ident in disabled:
                    continue
                self._load_one(ident, manifest)

    def _load_one(self, ident, manifest):
        if ident in self._modules:
            return
        python = manifest.get("_python")
        if python is None:
            # A UI-only plugin still gets a context so its data folder and
            # event helpers are available from actions if it gains one later.
            self._contexts[ident] = PluginContext(self, manifest)
            return
        module_name = ("nexi_plugin_" + re.sub(r"[^a-zA-Z0-9_]", "_", ident)
                       + "_" + uuid.uuid4().hex[:8])
        try:
            spec = importlib.util.spec_from_file_location(module_name, python)
            if spec is None or spec.loader is None:
                raise ImportError("could not create a module spec")
            module = importlib.util.module_from_spec(spec)
            sys.modules[module_name] = module
            spec.loader.exec_module(module)
            context = PluginContext(self, manifest)
            setup = getattr(module, "setup", None) or getattr(
                module, "register", None)
            if callable(setup):
                setup(context)
            self._modules[ident] = module
            self._contexts[ident] = context
            self._errors.pop(ident, None)
            log.info("plugin loaded: %s (%s)", ident, manifest["name"])
        except Exception as exc:
            sys.modules.pop(module_name, None)
            self._actions.pop(ident, None)
            self._contexts.pop(ident, None)
            self._errors[ident] = f"Could not load the plugin: {exc}"
            log.exception("plugin %s failed to load", ident)

    def _unload_one(self, ident):
        module = self._modules.pop(ident, None)
        context = self._contexts.pop(ident, None)
        self._actions.pop(ident, None)
        self._errors.pop(ident, None)
        with self._lock:
            self._auth_providers = [item for item in self._auth_providers
                                    if item["plugin"] != ident]
        if module is None and context is None:
            return
        if module is not None:
            teardown = getattr(module, "teardown", None)
            if callable(teardown):
                try:
                    teardown()
                except Exception:
                    log.exception("plugin %s teardown failed", ident)
            for name, value in list(sys.modules.items()):
                if getattr(value, "__file__", None) == str(
                        getattr(module, "__file__", "")):
                    sys.modules.pop(name, None)
        log.info("plugin unloaded: %s", ident)

    def unload_all(self):
        with self._lock:
            for ident in list(self._modules):
                self._unload_one(ident)
            self._contexts.clear()
            self._actions.clear()

    def refresh(self) -> dict:
        with self._lock:
            self.unload_all()
            self._errors.clear()
            self.discover()
            self.load_enabled()
            return self.payload()

    def set_enabled(self, plugin_id, enabled) -> dict:
        ident = str(plugin_id or "").strip()
        with self._lock:
            if not self._manifests:
                self.discover()
            manifest = self._manifests.get(ident)
            if manifest is None:
                return {"ok": False, "error": "That plugin is not installed.",
                        "plugins": self.payload()["plugins"]}
            if enabled and not manifest["valid"]:
                return {"ok": False, "error": manifest["error"]
                        or "This plugin cannot be enabled.",
                        "plugins": self.payload()["plugins"]}
            disabled = self._disabled_ids()
            if enabled:
                disabled.discard(ident)
            else:
                disabled.add(ident)
            self._write_disabled(disabled)
            if enabled:
                self._load_one(ident, manifest)
            else:
                self._unload_one(ident)
            data = self.payload()
            data["ok"] = True
            return data

    def delete_plugin(self, plugin_id) -> dict:
        """Remove a user-installed plugin folder from disk."""
        ident = str(plugin_id or "").strip()
        with self._lock:
            if not self._manifests:
                self.discover()
            manifest = self._manifests.get(ident)
            if manifest is None:
                return {"ok": False, "error": "That plugin is not installed."}
            if manifest.get("builtin"):
                return {"ok": False,
                        "error": "Built-in plugins cannot be deleted."}
            folder = manifest.get("_folder")
            self._unload_one(ident)
            self._manifests.pop(ident, None)
            for kind, details in list(self._account_types.items()):
                if details.get("plugin") == ident:
                    self._account_types.pop(kind, None)
            disabled = self._disabled_ids()
            if ident in disabled:
                disabled.discard(ident)
                self._write_disabled(disabled)
            try:
                if folder is not None:
                    shutil.rmtree(folder)
            except OSError as exc:
                return {"ok": False,
                        "error": f"Could not delete the plugin: {exc}"}
            self._remove_avatar_files(ident)
            return self.payload()

    def reload_plugin(self, plugin_id) -> dict:
        """Re-read one plugin from disk and load it again.

        Unlike ``set_enabled`` this keeps the disabled state untouched: it is
        meant for picking up edited files (``plugin.json``, ``plugin.py`` or
        ``ui.js``) without restarting the launcher.
        """
        ident = str(plugin_id or "").strip()
        with self._lock:
            if not self._manifests:
                self.discover()
            manifest = self._manifests.get(ident)
            if manifest is None:
                return {"ok": False, "error": "That plugin is not installed.",
                        "plugins": self.payload()["plugins"]}
            folder = manifest.get("_folder")
            builtin = bool(manifest.get("builtin"))
            self._unload_one(ident)
            self._manifests.pop(ident, None)
            refreshed = self._read_manifest(folder) if folder is not None else None
            if refreshed is None:
                self._errors[ident] = "The plugin could not be read."
            else:
                refreshed["builtin"] = builtin
                key = refreshed.get("id") or f"?{manifest.get('folder') or ''}"
                self._manifests[key] = refreshed
                if refreshed.get("valid"):
                    for item in refreshed.get("account_types") or []:
                        self._register_account_type(
                            key, item.get("id"), item.get("label", ""))
                        if item.get("secret_fields"):
                            secret_store.register_account_secrets(
                                item.get("id"), item.get("secret_fields"))
                    if key not in self._disabled_ids():
                        self._load_one(key, refreshed)
            data = self.payload()
            data["ok"] = True
            return data

    # --------------------------------------------------------------- runtime
    def _register_action(self, ident, name, func, description=""):
        with self._lock:
            self._actions.setdefault(ident, {})[name] = {
                "func": func, "description": description}

    def _register_account_type(self, ident, kind, label=""):
        kind = str(kind or "").strip().lower()
        valid = _native_call("plugins_valid_account_kind", kind)
        if valid is None:
            valid = bool(re.fullmatch(r"[a-z0-9][a-z0-9._-]{1,31}", kind))
        if not valid:
            raise ValueError(
                "Account types use lower-case letters, digits, dots, dashes "
                "and underscores.")
        with self._lock:
            # Only manifest-declared types are cleaned up when a plugin is
            # unloaded; a type registered from code stays, so accounts that
            # already exist are never silently dropped on a reload.
            self._account_types.setdefault(kind, {"label": "", "plugin": ""})
            self._account_types[kind]["label"] = (_text(label, 40)
                                                  or self._account_types[kind]["label"])
            self._account_types[kind]["plugin"] = ident

    def account_types(self) -> dict:
        """``{kind: label}`` for every account type plugins declared."""
        with self._lock:
            return {kind: details.get("label") or ""
                    for kind, details in self._account_types.items()}

    def account_label(self, kind) -> str:
        with self._lock:
            return (self._account_types.get(str(kind or "").lower())
                    or {}).get("label") or ""

    def _register_auth_provider(self, ident, func, description=""):
        if not callable(func):
            raise TypeError("An auth provider must be callable.")
        with self._lock:
            self._auth_providers = [
                item for item in self._auth_providers
                if not (item["plugin"] == ident
                        and item["description"] == description)]
            self._auth_providers.append({
                "plugin": ident, "func": func, "description": description})

    def auth_for(self, account, instance=None) -> dict | None:
        """Ask the plugins for launch credentials for *account*.

        Returns an auth dictionary (see :meth:`PluginContext.
        register_auth_provider`) or ``None`` when nobody handles the type. If
        a provider fails, its message is returned as ``{"error": ...}`` so the
        page can explain what happened instead of a generic failure.
        """
        if not isinstance(account, dict):
            return None
        with self._lock:
            providers = list(self._auth_providers)
        errors = []
        for entry in providers:
            ident = entry["plugin"]
            if self._is_off(ident) or ident in self._errors:
                continue
            try:
                result = entry["func"](dict(account), instance)
            except Exception as exc:
                log.warning("plugin %s auth provider failed: %s", ident, exc)
                errors.append(str(exc) or "Plugin sign-in failed.")
                continue
            if isinstance(result, dict) and result:
                return result
        if errors:
            return {"error": errors[-1]}
        return None

    def _is_off(self, ident) -> bool:
        """True when a plugin is switched off, bundled ones included."""
        return ident in self._disabled_ids()

    def call(self, plugin_id, action, payload=None) -> dict:
        ident = str(plugin_id or "").strip()
        name = str(action or "").strip()
        with self._lock:
            disabled = self._is_off(ident)
            details = (self._actions.get(ident) or {}).get(name)
            error = self._errors.get(ident)
        if disabled:
            return {"ok": False, "error": "That plugin is disabled."}
        if error:
            return {"ok": False, "error": error}
        if details is None:
            return {"ok": False, "error": "Unknown plugin action."}
        try:
            result = details["func"](payload)
        except Exception as exc:
            log.exception("plugin %s action %s failed", ident, name)
            return {"ok": False, "error": str(exc) or "Plugin action failed."}
        if result is None:
            return {"ok": True}
        if isinstance(result, dict):
            return result
        return {"ok": True, "result": result}

    def script(self, plugin_id) -> dict:
        ident = str(plugin_id or "").strip()
        with self._lock:
            manifest = self._manifests.get(ident)
            if manifest is None:
                return {"ok": False, "error": "That plugin is not installed."}
            if not manifest["valid"]:
                return {"ok": False, "error": manifest["error"]
                        or "This plugin is not valid."}
            if self._is_off(ident):
                return {"ok": False, "error": "That plugin is disabled."}
            path = manifest.get("_ui")
            if path is None:
                return {"ok": False, "error": "This plugin has no page script."}
            try:
                if path.stat().st_size > SCRIPT_MAX_BYTES:
                    return {"ok": False, "error": "The UI script is too large."}
                natively = _native_call("plugins_read_script", str(path),
                                        int(SCRIPT_MAX_BYTES))
                if natively is not None:
                    data = _json.loads(natively)
                    if not data.get("ok"):
                        return {"ok": False,
                                "error": data.get("error")
                                or "Could not read the script."}
                    source = data.get("js") or ""
                else:
                    source = path.read_text(encoding="utf-8-sig")
            except OSError as exc:
                return {"ok": False, "error": f"Could not read the script: {exc}"}
            return {"ok": True, "js": source,
                    "manifest": self._public(manifest)}
