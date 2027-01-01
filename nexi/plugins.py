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
import hashlib
import importlib.util
import io
import json
import os
import re
import shutil
import stat
import sys
import tempfile
import threading
import uuid
import zipfile
from pathlib import Path

from . import config, secret_store
from .logging_setup import log
from .util import _read_json, atomic_write_text, confirm_dialog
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

# Every fine-grained permission a plugin can ask for, in the order shown to
# the user.
PERMISSIONS = (
    "state",
    "accounts.read", "accounts.manage", "accounts.login", "accounts.nexi",
    "accounts.nexi.social",
    "plugins.read", "plugins.manage", "plugins.call",
    "ui.mount", "ui.style",
    "game.launch", "game.control", "game.repair",
    "content.search", "content.manage",
    "mods.read", "mods.manage",
    "instances.read", "instances.manage", "instances.settings",
    "files.read", "files.manage",
    "worlds.read", "worlds.manage",
    "servers.read", "servers.manage",
    "packs.read", "packs.manage",
    "logs.read", "logs.open",
    "network.read", "network.manage",
    "skins.read", "skins.manage",
    "shared.read", "shared.manage",
    "vcs.read", "vcs.manage",
    "window.read", "window.manage",
    "settings.manage", "setup.manage", "optimize.manage",
    "update.check", "update.install",
    "background.manage", "launcher.other",
)

# Coarse names written by older manifests and saved grants. They stay valid
# and expand to their fine-grained permissions.
LEGACY_PERMISSIONS = {
    "accounts": ("accounts.read", "accounts.manage", "accounts.login",
                 "accounts.nexi", "accounts.nexi.social"),
    "plugins": ("plugins.read", "plugins.manage", "plugins.call"),
    "launcher": tuple(name for name in PERMISSIONS[11:]),
}

# Internal marker: changing permissions is never covered by a grantable
# permission, so a plugin cannot call the management methods even if it has
# plugin management permissions.
ADMIN_PERMISSION = "admin"

_METHOD_GROUPS = {
    "state": ("state", "language", "_running_slugs", "poll"),
    "accounts.read": ("_accounts", "_account_by_id", "_active_account"),
    "accounts.manage": ("_upsert_account", "_update_account", "_save",
                        "account_remove", "account_select",
                        "account_reorder"),
    "accounts.login": ("ms_login", "ms_cancel_login", "ms_logout",
                       "offline", "ely"),
    "accounts.nexi": ("nexi", "nexi_login", "nexi_verify",
                      "nexi_cancel_login", "nexi_logout", "nexi_profile",
                      "nexi_browser_login", "nexi_browser_login_cancel",
                      "nexi_unlink_minecraft", "nexi_link_start",
                      "nexi_link_account", "nexi_handle_link",
                      "set_nexi_base_url"),
    "accounts.nexi.social": ("nexi_friends", "nexi_friend_accept",
                             "nexi_friend_decline", "site_profile_url",
                             "nexi_send_presence", "nexi_sync_profile_playtime",
                             "nexi_send_server_activity",
                             "nexi_send_playtime"),
    "plugins.read": ("plugins_list", "plugins_script",
                     "plugins_open_folder"),
    "plugins.call": ("plugins_call",),
    "plugins.manage": ("plugins_set_enabled", "plugins_reload",
                       "plugins_reload_one", "plugins_delete",
                       "plugins_import_zip"),
    "game.launch": ("play",),
    "game.control": ("game_stop", "game_kill", "game_restart", "cancel"),
    "game.repair": ("crash_fix", "crash_plan", "crash_apply",
                    "verify_files"),
    "content.search": ("content_search", "content_status",
                       "content_details", "content_open_url"),
    "content.manage": ("content_install", "content_uninstall",
                       "content_update", "pack_install", "pack_uninstall",
                       "pack_update", "modpack_install", "loader_install"),
    "mods.read": ("mods_search", "mods_status", "mods_check_updates",
                  "mods_versions_available", "mods_conflicts",
                  "mods_fix_plan", "mods_find_source", "modpack_status"),
    "mods.manage": ("mods_install", "mods_uninstall", "mods_update",
                    "mods_update_all", "mods_change_version", "mods_toggle",
                    "mods_set_locked",
                    "mods_ignore_conflict", "mods_fix_conflicts",
                    "mods_fix_apply", "mods_install_missing",
                    "modpack_update"),
    "instances.read": ("versions", "builds", "active_instance",
                       "profile_contents", "refresh_instances",
                       "resolve_pack_icons", "screenshot_list",
                       "screenshot_copy", "resolve_mod_icons", "export_scan"),
    "instances.manage": ("create", "update_instance", "duplicate_profile",
                         "create_shortcut",
                         "delete", "open", "open_instance",
                         "reorder_instances", "select", "export_profile",
                         "import_launcher_instance", "pick_modrinth_instance",
                         "pick_prism_instance", "pick_modpack",
                         "import_modpack", "import_modpack_upload",
                         "scan_modpack", "set_profile_icon",
                         "clear_profile_icon", "set_profile_banner",
                         "clear_profile_banner", "pick_image"),
    "instances.settings": ("set_player", "set_ram", "set_game_defaults",
                           "apply_game_defaults", "instance_set_java_args",
                           "instance_set_pre_commands",
                           "instance_apply_jvm", "instance_optimize",
                           "instance_set_auto_backup", "instance_set_account",
                           "create_build_template", "build_template_details",
                           "template_add_mod", "template_add_pack",
                           "template_add_pack_folder", "template_add_config",
                           "template_import_options", "template_save_options",
                           "template_save_defaults", "template_set_meta",
                           "template_search", "template_install_modrinth",
                           "template_remove_entry", "template_open_folder",
                           "set_instance_template_dir",
                           "pick_instance_template_dir",
                           "apply_instance_template_to_build",
                           "add_instance_dir", "remove_instance_dir",
                           "pick_instance_dir"),
    "files.read": ("profile_files", "profile_file_read",
                   "profile_files_search", "profile_file_open"),
    "files.manage": ("profile_file_write", "profile_file_rename",
                     "profile_file_delete", "profile_trash",
                     "profile_trash_restore", "profile_trash_empty",
                     "profile_file_mkdir", "profile_file_create",
                     "profile_file_import", "profile_file_undo",
                     "profile_file_redo"),
    "worlds.read": ("home_state", "world_map", "world_info", "world_tile",
                    "world_backups"),
    "worlds.manage": ("world_action", "world_restore", "world_export",
                      "world_import", "world_import_upload"),
    "servers.read": ("servers_list", "servers_ping"),
    "servers.manage": ("servers_save",),
    "packs.read": ("packs_state",),
    "packs.manage": ("packs_save", "pack_action", "pack_toggle"),
    "logs.read": ("game_logs_read", "logs_read", "share_game_log",
                  "share_launcher_log"),
    "logs.open": ("game_logs_open", "logs_open"),
    "network.read": ("network_log", "network_check"),
    "network.manage": ("network_clear", "set_proxy", "set_dns"),
    "skins.read": ("skin_state", "skin_history", "skin_capes",
                   "skin_cape_texture"),
    "skins.manage": ("skin_history_use", "skin_history_clear", "skin_pick",
                     "skin_set_image", "skin_variant", "skin_apply",
                     "skin_cape_set", "skin_from_site"),
    "shared.read": ("shared_info", "shared_available"),
    "shared.manage": ("shared_publish", "shared_unpublish",
                      "shared_add_member", "shared_remove_member",
                      "shared_join", "shared_sync", "shared_auto_sync"),
    "vcs.read": ("vcs_state", "vcs_diff"),
    "vcs.manage": ("vcs_snapshot", "vcs_restore", "vcs_delete", "vcs_connect",
                   "vcs_disconnect", "vcs_sync", "vcs_pull"),
    "window.read": ("window_state",),
    "window.manage": ("window_minimize", "window_toggle_maximize",
                      "window_activate", "window_close", "window_resize"),
    "settings.manage": ("set_default_ram", "set_theme", "set_custom_color",
                        "set_design", "set_color_mode", "set_snow",
                        "set_mojang_skins",
                        "set_side_expanded", "set_side_width",
                        "set_builds_position", "set_nav_position",
                        "build_templates", "save_build_template", "delete_build_template",
                        "rename_build_template",
                        "set_header_position",
                        "set_language", "set_pet", "set_pet_spot",
                        "set_home_pick",
                        "complete_onboarding", "accept_legal", "set_java",
                        "pick_java", "java_custom_list", "java_custom_install",
                        "java_custom_remove", "open_shared", "save_ui_cache",
                        "load_ui_cache", "log_js", "on_close", "busy"),
    "setup.manage": ("setup_defaults", "apply_setup"),
    "optimize.manage": ("optimize_plan", "optimize_apply",
                        "optimize_disable_plan", "optimize_disable"),
    "update.check": ("update_check",),
    "update.install": ("update_install", "launcher_restart"),
    "background.manage": ("background_pick", "background_use",
                          "background_remove", "background_open_defaults",
                          "background_clear"),
}
_METHOD_PERMISSIONS = {
    method: permission
    for permission, methods in _METHOD_GROUPS.items()
    for method in methods
}
_METHOD_PREFIXES = (
    ("plugins_", "plugins.manage"),
    ("account_", "accounts.manage"),
    ("ms_", "accounts.login"),
    ("nexi_", "accounts.nexi"),
)


def normalize_permissions(names) -> list:
    """Expand legacy umbrella names and drop unknown or duplicate names."""
    wanted = set()
    for raw in names or ():
        if not isinstance(raw, str):
            continue
        name = raw.strip()
        if name in PERMISSIONS:
            wanted.add(name)
        elif name in LEGACY_PERMISSIONS:
            wanted.update(LEGACY_PERMISSIONS[name])
    return [name for name in PERMISSIONS if name in wanted]


def permission_for_method(method) -> str:
    """Permission needed for one launcher bridge method ("" = always ok)."""
    name = str(method or "").strip()
    if name == "_event":
        return ""
    if name in ("plugins_set_permissions", "plugins_set_manifest_permissions"):
        return ADMIN_PERMISSION
    found = _METHOD_PERMISSIONS.get(name)
    if found is not None:
        return found
    for prefix, permission in _METHOD_PREFIXES:
        if name.startswith(prefix):
            return permission
    return "launcher.other"


def _permission_denied(ident, permission, method=""):
    detail = f" (needed for {method})" if method else ""
    return PermissionError(
        f'Plugin "{ident}" does not have the "{permission}" permission'
        f"{detail}.")


PERMISSIONS_ERROR = (
    'plugin.json must list the plugin permissions in a "permissions" array '
    '(use "permissions": [] when it needs none).')


def _read_permissions(raw):
    """Validate the manifest's required ``permissions`` list."""
    if not isinstance(raw, list):
        return False, []
    return True, normalize_permissions(raw)


def _fill_manifest_default_enabled(entry):
    """Read the optional ``default_enabled`` flag from plugin.json.

    Native manifests do not carry this field, so it is read from disk when
    missing. Only bundled optional plugins act on it (see
    ``PluginManager._install_optional``).
    """
    if not isinstance(entry, dict) or "default_enabled" in entry:
        return entry
    enabled = False
    folder = entry.get("_folder")
    if folder:
        try:
            data = json.loads((Path(folder) / MANIFEST_NAME).read_text(
                encoding="utf-8-sig"))
            enabled = isinstance(data, dict) and data.get(
                "default_enabled") is True
        except (OSError, ValueError, TypeError):
            enabled = False
    entry["default_enabled"] = enabled
    return entry


def _fill_manifest_permissions(entry):
    """Fill permissions for manifests returned by an older native build.

    Older native builds treated a missing field as full access. That is no
    longer allowed: such a manifest is reported as invalid here so the plugin
    cannot load until it lists its permissions.
    """
    if not isinstance(entry, dict):
        return entry
    _fill_manifest_default_enabled(entry)
    if "permissions_declared" in entry:
        if "permissions_analyzed" not in entry:
            _fill_manifest_analysis(entry)
        return entry
    declared, permissions = False, []
    if entry.get("valid"):
        folder = entry.get("_folder")
        try:
            path = Path(folder) / MANIFEST_NAME
            data = json.loads(path.read_text(encoding="utf-8-sig"))
            if isinstance(data, dict) and isinstance(
                    data.get("permissions"), list):
                declared, permissions = _read_permissions(
                    data.get("permissions"))
            else:
                entry["valid"] = False
                entry["error"] = PERMISSIONS_ERROR
        except (OSError, ValueError, TypeError):
            entry["valid"] = False
            entry["error"] = PERMISSIONS_ERROR
    entry["permissions_declared"] = declared
    entry["permissions"] = permissions
    if "permissions_analyzed" not in entry:
        _fill_manifest_analysis(entry)
    return entry


_PY_RECEIVER = r"(?:_api|api|self\._api|self\.api|ctx)"
_JS_STATE_RE = re.compile(r"\.\s*state\s*\(")
_JS_MOUNT_RE = re.compile(r"\.\s*mount\s*\(")
_JS_STYLE_RE = re.compile(r"\.\s*style\s*\(")
_JS_LAUNCHER_LITERAL_RE = re.compile(
    r"\.\s*launcher\s*\(\s*([\"'])([^\"']+)\1")
_JS_LAUNCHER_CALL_RE = re.compile(r"\.\s*launcher\s*\(\s*([^\s)])")
_PY_STATE_RE = re.compile(_PY_RECEIVER + r"\s*\.\s*state\s*\(")
_PY_ACCOUNTS_RE = re.compile(
    _PY_RECEIVER + r"\s*\.\s*"
    r"(?:add_account|register_account_type|register_auth_provider)\s*\(")
_PY_ALIAS_RE = re.compile(
    r"(?m)^[ \t]*([A-Za-z_]\w*)[ \t]*=[ \t]*(?:self\.)?(?:_api|api|ctx)"
    r"[ \t]*\.[ \t]*launcher\b")
_PY_ALIAS_GETATTR_RE = re.compile(
    r"(?m)^[ \t]*([A-Za-z_]\w*)[ \t]*=[ \t]*getattr\([ \t]*"
    r"(?:self\.)?(?:_api|api|ctx)[ \t]*,[ \t]*[\"']launcher[\"']")
_PY_DIRECT_LAUNCHER_RE = re.compile(
    _PY_RECEIVER + r"\s*\.\s*launcher\s*\.\s*([A-Za-z_]\w*)\s*\(")
_PY_KNOWN_ATTRS = {
    "_accounts": "accounts.read", "_account_by_id": "accounts.read",
    "_active_account": "accounts.read", "_upsert_account": "accounts.manage",
    "_update_account": "accounts.manage", "_save": "accounts.manage",
    "_running_slugs": "state", "language": "state",
}
_SOURCE_MAX = 4 * 1024 * 1024


def _strip_js_source(text: str) -> str:
    """Drop JS comments while keeping strings (method names live there)."""
    out = []
    i, size = 0, len(text)
    while i < size:
        char = text[i]
        if char in "\"'`":
            quote = char
            out.append(char)
            i += 1
            while i < size:
                char = text[i]
                out.append(char)
                i += 1
                if char == "\\" and i < size:
                    out.append(text[i])
                    i += 1
                    continue
                if char == quote:
                    break
            continue
        if char == "/" and i + 1 < size and text[i + 1] == "/":
            while i < size and text[i] not in "\r\n":
                i += 1
            continue
        if char == "/" and i + 1 < size and text[i + 1] == "*":
            i += 2
            while i + 1 < size and not (
                    text[i] == "*" and text[i + 1] == "/"):
                i += 1
            i = min(size, i + 2)
            out.append(" ")
            continue
        out.append(char)
        i += 1
    return "".join(out)


def _strip_python_source(text: str) -> str:
    """Drop Python comments and docstrings, keeping single-line strings."""
    out = []
    i, size = 0, len(text)
    while i < size:
        char = text[i]
        if char == "#":
            while i < size and text[i] not in "\r\n":
                i += 1
            continue
        if char in "\"'":
            if text.startswith(char * 3, i):
                i += 3
                while i < size and not text.startswith(char * 3, i):
                    if text[i] == "\\":
                        i += 2
                    else:
                        i += 1
                i += 3
                out.append(" ")
                continue
            out.append(char)
            i += 1
            while i < size:
                ch = text[i]
                out.append(ch)
                i += 1
                if ch == "\\" and i < size:
                    out.append(text[i])
                    i += 1
                    continue
                if ch == char:
                    break
            continue
        out.append(char)
        i += 1
    return "".join(out)


def _read_source(path, limit=_SOURCE_MAX):
    if path is None or str(path).strip() == "":
        return None
    try:
        target = Path(str(path))
        if not target.is_file() or target.stat().st_size > limit:
            raise OSError("unreadable")
        return target.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return None


def analyze_permissions(python_path, ui_path):
    """Permission names a plugin's own code appears to call.

    Returns ``(needed_in_canonical_order, analyzed)``. ``analyzed`` is False
    when a source file could not be read or the code makes dynamic API calls
    that cannot be resolved statically, so callers avoid marking permissions
    as unused in uncertain cases.
    """
    needed = set()
    analyzed = True
    if ui_path is not None and str(ui_path).strip():
        source = _read_source(ui_path)
        if source is None:
            analyzed = False
        else:
            source = _strip_js_source(source)
            if _JS_STATE_RE.search(source):
                needed.add("state")
            if _JS_MOUNT_RE.search(source):
                needed.add("ui.mount")
            if _JS_STYLE_RE.search(source):
                needed.add("ui.style")
            for match in _JS_LAUNCHER_LITERAL_RE.finditer(source):
                needed.add(permission_for_method(match.group(2)))
            for match in _JS_LAUNCHER_CALL_RE.finditer(source):
                if match.group(1) not in "\"'`":
                    analyzed = False
    if python_path is not None and str(python_path).strip():
        source = _read_source(python_path)
        if source is None:
            analyzed = False
        else:
            source = _strip_python_source(source)
            if _PY_STATE_RE.search(source):
                needed.add("state")
            if _PY_ACCOUNTS_RE.search(source):
                needed.add("accounts.manage")
            aliases = set(_PY_ALIAS_RE.findall(source))
            aliases.update(_PY_ALIAS_GETATTR_RE.findall(source))
            for match in _PY_DIRECT_LAUNCHER_RE.finditer(source):
                needed.add(permission_for_method(match.group(1)))
            for alias in aliases:
                escaped = re.escape(alias)
                for match in re.finditer(
                        rf"\b{escaped}\s*\.\s*([A-Za-z_]\w*)\s*\(", source):
                    needed.add(permission_for_method(match.group(1)))
                for match in re.finditer(
                        rf"\b{escaped}\s*\.\s*([A-Za-z_]\w*)\b", source):
                    known = _PY_KNOWN_ATTRS.get(match.group(1))
                    if known:
                        needed.add(known)
            targets = [re.escape(alias) for alias in sorted(aliases)]
            targets.append(r"(?:self\.)?(?:_api|api|ctx)")
            targets.append(r"_host\s*\(\s*\)")
            for target in targets:
                if re.search(
                        rf"getattr\s*\(\s*{target}\s*,\s*[^\"'\s)]",
                        source):
                    analyzed = False
                    break
    return [name for name in PERMISSIONS if name in needed], analyzed


def _fill_manifest_analysis(entry):
    """Attach the code-permission analysis used to mark unused permissions."""
    if not isinstance(entry, dict):
        return entry
    needed, analyzed = analyze_permissions(entry.get("_python"),
                                           entry.get("_ui"))
    requested = [name for name in (entry.get("permissions") or [])
                 if isinstance(name, str)]
    entry["needed_permissions"] = needed
    entry["permissions_analyzed"] = bool(analyzed)
    if analyzed:
        entry["unused_permissions"] = [
            name for name in PERMISSIONS
            if name in requested and name not in needed]
        entry["undeclared_permissions"] = [
            name for name in PERMISSIONS
            if name in needed and name not in requested]
    else:
        entry["unused_permissions"] = []
        entry["undeclared_permissions"] = []
    return entry


def _seal_grants(grants: dict) -> str:
    """Protect the saved grants from a plain JSON edit of plugins.json."""
    raw = json.dumps(grants, ensure_ascii=False, separators=(",", ":"))
    if os.name == "nt":
        return secret_store.encrypt_secret(raw)
    return raw


def _unseal_grants(blob) -> dict:
    if not isinstance(blob, str) or not blob:
        return {}
    raw = secret_store.decrypt_secret(blob) if os.name == "nt" else blob
    if not raw:
        return {}
    try:
        data = json.loads(raw)
    except (TypeError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}

DEFAULT_STATE = config.DATA_DIR / "plugins.json"
DEFAULT_DIR = config.DATA_DIR / "plugins"
DEFAULT_AVATARS = config.DATA_DIR / "plugin-avatars"

AVATAR_SUFFIXES = {".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"}
AVATAR_MAX_BYTES = 4 * 1024 * 1024

ARCHIVE_MAX_ENTRIES = 2000
ARCHIVE_MAX_FILE = 32 * 1024 * 1024
ARCHIVE_MAX_TOTAL = 128 * 1024 * 1024
ARCHIVE_MAX_SIZE = 64 * 1024 * 1024


def default_plugins_dir() -> Path:
    """Folder plugins are read from; ``NEXI_PLUGINS_DIR`` overrides it."""
    override = os.environ.get("NEXI_PLUGINS_DIR", "").strip()
    if override:
        return Path(override).expanduser()
    return DEFAULT_DIR


BUILTIN_ARCHIVE = Path(__file__).resolve().parent / "builtin_plugins.zip"
BUILTIN_ARCHIVE_MAX_ENTRIES = 2000
BUILTIN_ARCHIVE_MAX_FILE = 32 * 1024 * 1024
BUILTIN_ARCHIVE_MAX_TOTAL = 128 * 1024 * 1024


def _extract_builtin_archive() -> Path:
    """Unpack the built-in plugins embedded in the launcher.

    The plugins travel inside the app as one archive (``builtin_plugins.zip``
    next to this module, bundled into the executable by PyInstaller). They are
    unpacked into a versioned folder in the launcher's data directory so the
    plugin host can import their Python modules. Deleting or editing that
    folder does not change what ships with the launcher: the next start puts
    the bundled copy back.
    """
    root = config.DATA_DIR / "builtin-plugins"
    try:
        data = BUILTIN_ARCHIVE.read_bytes()
    except OSError as exc:
        log.warning("plugins: bundled builtin_plugins.zip is missing: %s", exc)
        return root / "missing"
    tag = hashlib.sha256(data).hexdigest()[:16]
    target = root / tag
    marker = target / ".complete"
    if marker.is_file():
        return target
    staging = root / f".{tag}-{os.getpid()}-{threading.get_ident()}"
    try:
        if staging.exists():
            shutil.rmtree(staging)
        staging.mkdir(parents=True)
        total = 0
        with zipfile.ZipFile(io.BytesIO(data)) as bundle:
            entries = bundle.infolist()
            if len(entries) > BUILTIN_ARCHIVE_MAX_ENTRIES:
                raise ValueError("too many files")
            for info in entries:
                if info.is_dir():
                    continue
                if (info.external_attr >> 16) & 0o170000 == 0o120000:
                    continue
                raw = info.filename.replace("\\", "/")
                parts = [part for part in raw.split("/")
                         if part and part != "."]
                if (not parts or raw.startswith("/")
                        or ".." in parts or ":" in parts[0]
                        or "__pycache__" in parts):
                    raise ValueError(f"unsafe path {info.filename!r}")
                if info.file_size > BUILTIN_ARCHIVE_MAX_FILE:
                    raise ValueError("a bundled file is too large")
                total += info.file_size
                if total > BUILTIN_ARCHIVE_MAX_TOTAL:
                    raise ValueError("the bundled archive is too large")
                dest = staging.joinpath(*parts)
                dest.parent.mkdir(parents=True, exist_ok=True)
                with bundle.open(info) as src, open(dest, "wb") as out:
                    shutil.copyfileobj(src, out)
        marker_text = tag
        (staging / ".complete").write_text(marker_text, encoding="ascii")
        if target.exists():
            shutil.rmtree(target, ignore_errors=True)
        os.replace(staging, target)
    except (OSError, ValueError, zipfile.BadZipFile) as exc:
        log.warning("plugins: could not unpack builtin_plugins.zip: %s", exc)
        shutil.rmtree(staging, ignore_errors=True)
        if not marker.is_file():
            target.mkdir(parents=True, exist_ok=True)
        return target
    return target


def default_builtin_dir() -> Path:
    """Folder with the plugins that ship inside the launcher.

    The plugins are packed into ``builtin_plugins.zip`` inside the app and
    unpacked by :func:`_extract_builtin_archive` into the launcher data
    directory under a content hash. They stay outside the user's plugin folder,
    so a bundled plugin cannot be removed, replaced or lost with the app
    folder. ``NEXI_BUILTIN_PLUGINS_DIR`` is a development override only.
    """
    override = os.environ.get("NEXI_BUILTIN_PLUGINS_DIR", "").strip()
    if override:
        return Path(override).expanduser()
    return _extract_builtin_archive()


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


def _archive_target(root: Path, name: str) -> Path | None:
    """Resolve one zip member inside *root*, rejecting traversal and drives."""
    normalized = str(name or "").strip().replace("\\", "/")
    if (not normalized or normalized.endswith("/") or normalized.startswith("/")
            or normalized.startswith("~")):
        return None
    if len(normalized) >= 2 and normalized[0].isalpha() \
            and normalized[1] == ":":
        return None
    parts = [part for part in normalized.split("/")
             if part not in ("", ".")]
    if not parts or any(part == ".." or ":" in part or "\x00" in part
                        for part in parts):
        return None
    if parts[0] == "__MACOSX" or parts[-1] == ".DS_Store":
        return None
    try:
        base = root.resolve()
        target = (base / Path(*parts)).resolve()
    except OSError:
        return None
    if target != base and base not in target.parents:
        return None
    return target


def _archive_plugin_root(payload: Path) -> Path | None:
    """Find the folder holding plugin.json inside an extracted archive."""
    if (payload / MANIFEST_NAME).is_file():
        return payload
    candidates = []
    for folder, dirs, files in os.walk(payload):
        dirs[:] = sorted(
            name for name in dirs
            if not name.startswith(".") and name != "__MACOSX")
        here = Path(folder)
        depth = len(here.relative_to(payload).parts)
        if MANIFEST_NAME in files and depth <= 3:
            candidates.append((depth, folder.casefold(), here))
            if depth >= 3:
                dirs[:] = []
    if not candidates:
        return None
    candidates.sort(key=lambda item: (item[0], item[1]))
    return candidates[0][2]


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
        # Name-mangled on purpose: plugin code should use the documented API
        # instead of reaching into the manager that owns grants and loading.
        self.__manager = manager
        self.manifest = dict(manifest)
        self.id = manifest["id"]
        self.name = manifest["name"]
        self.version = manifest["version"]
        self.folder = Path(manifest.get("_folder")
                           or manager.root / manifest["folder"])
        self._permissions = manager.effective_permissions(manifest)
        self._host = None
        self._launcher_view = _PluginLauncherView(self)

    def has_permission(self, permission) -> bool:
        """True when the user allowed *permission* for this plugin."""
        return str(permission or "") in self._permissions

    def require_permission(self, permission):
        if permission and not self.has_permission(permission):
            raise _permission_denied(self.id, permission)

    def _raw_host(self):
        return self.__manager.host

    def _scoped_host(self):
        if self._host is None:
            self._host = self.__manager.scoped_host(self.id)
        return self._host

    @property
    def data_dir(self) -> Path:
        """A private, writable folder for this plugin (created on demand)."""
        if self.manifest.get("builtin"):
            return self.__manager.builtin_data_dir(self.id, self.folder)
        path = self.folder / "data"
        path.mkdir(parents=True, exist_ok=True)
        return path

    @property
    def launcher_dir(self) -> Path:
        return config.DATA_DIR

    @property
    def launcher(self):
        """The launcher bridge, limited to the permissions this plugin has.

        Calls go through a view that checks the plugin's permissions and
        tags the request with this plugin's id, so the backend can check
        them again. Methods this plugin did not ask for raise
        ``PermissionError`` instead of running.
        """
        return self._launcher_view

    def log(self, message):
        log.info("[plugin %s] %s", self.id, str(message)[:4000])

    def status(self, text, error=False):
        """Show a line in the launcher's status bar / toast area."""
        self.__manager.host._event(
            "status", screen="", text=str(text), error=bool(error))

    def event(self, kind, data=None):
        """Send a custom event to this plugin's page script."""
        self.__manager.host._event(
            "plugin", plugin=self.id, event=str(kind or "event"),
            data=data if isinstance(data, dict) else {"value": data})

    def state(self):
        """A snapshot of the launcher state (needs the ``state`` permission)."""
        self.require_permission("state")
        return self._scoped_host().state()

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
        self.__manager._register_action(self.id, name, func,
                                       _text(description, 300))

    def register_account_type(self, kind, label=""):
        """Declare an account type this plugin handles (for example a custom
        provider).

        The type becomes part of the account store, so accounts survive a
        restart, and the Settings account list shows *label* next to them.
        """
        self.require_permission("accounts.manage")
        self.__manager._register_account_type(self.id, kind, label)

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
        self.require_permission("accounts.manage")
        self.__manager._register_auth_provider(
            self.id, func, _text(description, 300))

    def add_account(self, account):
        """Store an account and make it active; returns the stored entry.

        Intended for plugins that own an account type. The entry is written
        to ``accounts.json`` exactly like a built-in account, so Settings can
        select and remove it.
        """
        self.require_permission("accounts.manage")
        host = self._scoped_host()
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


class _PluginLauncherView:
    """Permission-checked view of the launcher bridge for one plugin."""

    _LOCAL = ("_lock", "player")

    def __init__(self, context: PluginContext):
        object.__setattr__(self, "_PluginLauncherView__context", context)

    def __getattr__(self, name):
        if name.startswith("__") and name.endswith("__"):
            raise AttributeError(name)
        context = object.__getattribute__(self, "_PluginLauncherView__context")
        if name in self._LOCAL:
            return getattr(context._raw_host(), name)
        permission = permission_for_method(name)
        if permission:
            context.require_permission(permission)
        return getattr(context._scoped_host(), name)


class _ScopedHost:
    """Permission-checked fallback for hosts without their own scoping.

    The Rust plugin host tags requests with the plugin id and checks them in
    the backend. The in-process Python host has no separate channel, so this
    wrapper still applies the same permission map before delegating.
    """

    _LOCAL = ("_lock", "player")

    def __init__(self, manager: "PluginManager", plugin_id: str, host):
        object.__setattr__(self, "_ScopedHost__manager", manager)
        object.__setattr__(self, "_ScopedHost__plugin_id", str(plugin_id or ""))
        object.__setattr__(self, "_ScopedHost__host", host)

    def scoped(self, plugin_id):
        return _ScopedHost(
            object.__getattribute__(self, "_ScopedHost__manager"),
            plugin_id,
            object.__getattribute__(self, "_ScopedHost__host"))

    def __setattr__(self, name, value):
        if name == "player":
            setattr(object.__getattribute__(self, "_ScopedHost__host"),
                    name, value)
            return
        object.__setattr__(self, name, value)

    def __getattr__(self, name):
        if name.startswith("__") and name.endswith("__"):
            raise AttributeError(name)
        manager = object.__getattribute__(self, "_ScopedHost__manager")
        ident = object.__getattribute__(self, "_ScopedHost__plugin_id")
        host = object.__getattribute__(self, "_ScopedHost__host")
        if name in self._LOCAL:
            return getattr(host, name)
        permission = permission_for_method(name)
        if permission == ADMIN_PERMISSION or (
                permission and not manager.has_permission(ident, permission)):
            raise _permission_denied(ident, permission, name)
        return getattr(host, name)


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
                 avatars_root=None, optional_root=None, confirm=None):
        self.host = host
        self._confirm = confirm if callable(confirm) else confirm_dialog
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
        self._grants_cache = None

    # ----------------------------------------------------------- permissions
    def _grants(self) -> dict:
        if self._grants_cache is None:
            state = self._state()
            data = _unseal_grants(state.get("permissions_sealed"))
            grants = {}
            for ident, value in data.items():
                if not isinstance(ident, str) or not isinstance(value, list):
                    continue
                clean = normalize_permissions(value)
                if clean:
                    grants[ident] = clean
            self._grants_cache = grants
        return {ident: list(value)
                for ident, value in self._grants_cache.items()}

    def _write_grants(self, grants: dict):
        clean = {}
        for ident, value in grants.items():
            names = normalize_permissions(value)
            if isinstance(ident, str) and names:
                clean[ident] = names
        self._grants_cache = {ident: list(value)
                              for ident, value in clean.items()}
        state = self._state()
        state.pop("permissions", None)
        if clean:
            state["permissions_sealed"] = _seal_grants(clean)
        else:
            state.pop("permissions_sealed", None)
        self._write_state(state)

    def requested_permissions(self, manifest: dict) -> list:
        """Permissions the manifest explicitly asks for."""
        return normalize_permissions(manifest.get("permissions") or [])

    def effective_permissions(self, manifest: dict) -> set:
        """Permissions the plugin really has: requested and granted."""
        if manifest.get("builtin"):
            return set(PERMISSIONS)
        ident = str(manifest.get("id") or "")
        granted = set(self._grants().get(ident) or [])
        return set(self.requested_permissions(manifest)) & granted

    def missing_permissions(self, manifest: dict) -> list:
        if manifest.get("builtin"):
            return []
        effective = self.effective_permissions(manifest)
        return [name for name in self.requested_permissions(manifest)
                if name not in effective]

    def has_permission(self, plugin_id, permission) -> bool:
        manifest = self._manifests.get(str(plugin_id or "").strip())
        if manifest is None:
            manifest = next(
                (item for item in self._manifests.values()
                 if item.get("folder") == plugin_id), None)
        if manifest is None:
            return False
        return str(permission or "") in self.effective_permissions(manifest)

    def scoped_host(self, plugin_id):
        """The bridge host tagged with *plugin_id* when the host supports it."""
        host = self.host
        scoped = getattr(host, "scoped", None)
        if callable(scoped):
            return scoped(str(plugin_id or ""))
        return _ScopedHost(self, str(plugin_id or ""), host)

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

        Bundled plugins whose manifest sets ``"default_enabled": true`` are
        the exception: on that first install they stay on and the permissions
        they declare are granted right away, so they work out of the box.
        Later changes by the user (disabling, revoking permissions) are kept.
        """
        installed_before = self._optional_installed()
        installed = _native_call("plugins_install_optional",
                                 str(self.optional_root), str(self.root),
                                 str(self.state_path))
        if installed is not None:
            self._disabled = None
            self._grants_cache = None
            self._enable_default_optional(installed_before)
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
        grants = self._grants()
        grants_changed = False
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
                requested = self.requested_permissions(manifest)
                if manifest.get("default_enabled") is True:
                    log.info("plugins: installed optional plugin %s (enabled)",
                             ident)
                    if requested:
                        have = set(grants.get(ident) or [])
                        merged = normalize_permissions(have | set(requested))
                        if merged != grants.get(ident):
                            grants[ident] = merged
                            grants_changed = True
                else:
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
        if grants_changed:
            self._write_grants(grants)

    def _optional_installed(self) -> set:
        state = self._state()
        return {str(item) for item in state.get("optional_installed") or []
                if isinstance(item, str)}

    def _enable_default_optional(self, installed_before):
        """Grant and enable bundled optional plugins installed just now.

        Runs after the native installer copied new plugins (and switched them
        off). Only plugins that live in the bundled ``optional_root`` and set
        ``"default_enabled": true`` are affected, and only on the install that
        added them: whatever the user changes afterwards stays as chosen.
        """
        if not self.optional_root.is_dir():
            return
        installed = self._optional_installed()
        new_ids = installed - set(installed_before)
        if not new_ids:
            return
        disabled = None
        grants = None
        for folder in sorted(self.optional_root.iterdir()):
            if not folder.is_dir():
                continue
            manifest = self._read_manifest(folder)
            if not manifest or not manifest.get("valid"):
                continue
            ident = manifest["id"]
            if ident not in new_ids or manifest.get("default_enabled") is not True:
                continue
            if not (self.root / folder.name).is_dir():
                continue
            if disabled is None:
                disabled = self._disabled_ids()
            if ident in disabled:
                disabled.discard(ident)
                self._write_disabled(disabled)
            requested = self.requested_permissions(manifest)
            if requested:
                if grants is None:
                    grants = self._grants()
                have = set(grants.get(ident) or [])
                merged = normalize_permissions(have | set(requested))
                if merged != grants.get(ident):
                    grants[ident] = merged
                    self._write_grants(grants)
            log.info("plugins: optional plugin %s is enabled by default", ident)

    # ------------------------------------------------------------ discovery
    def _scan(self, folder: Path) -> list:
        """Manifests inside one plugin folder, sorted by folder name."""
        encoded = _native_call("plugins_scan", str(folder))
        if encoded is not None:
            return [_fill_manifest_permissions(_path_fields(item))
                    for item in _json.loads(encoded)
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
        installed_before = self._optional_installed()
        encoded = _native_call("plugins_discover", str(self.root),
                               str(self.builtin_root), str(self.optional_root),
                               str(self.state_path))
        if encoded is not None:
            self._disabled = None
            self._grants_cache = None
            self._enable_default_optional(installed_before)
            for manifest in _json.loads(encoded):
                if not isinstance(manifest, dict):
                    continue
                _fill_manifest_permissions(_path_fields(manifest))
                key = manifest.get("id") or f"?{manifest.get('folder')}"
                found[key] = manifest
            self._manifests = found
            self._register_declared_types(found)
            return found
        self.ensure_dir()
        self._install_optional()
        self._grants_cache = None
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
            return (_fill_manifest_permissions(_path_fields(entry))
                    if isinstance(entry, dict) else None)
        path = folder / MANIFEST_NAME
        if not path.is_file():
            return None
        entry = {
            "id": "", "name": folder.name[:80], "version": "",
            "description": "", "author": "", "homepage": "",
            "api": API_VERSION, "folder": folder.name, "valid": False,
            "error": "", "builtin": False,
            "i18n": {}, "permissions_declared": False, "permissions": [],
            "default_enabled": False,
            "_folder": folder,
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
        if not isinstance(data.get("permissions"), list):
            entry["error"] = PERMISSIONS_ERROR
            return entry
        declared, permissions = _read_permissions(data.get("permissions"))
        entry["permissions_declared"] = declared
        entry["permissions"] = permissions
        entry["default_enabled"] = data.get("default_enabled") is True
        entry["valid"] = True
        _fill_manifest_analysis(entry)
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
            _json.dumps(actions), self._errors.get(ident) or "",
            _json.dumps(self._grants()))
        if encoded is not None:
            entry = _json.loads(encoded)
            if isinstance(entry, dict):
                for key in ("needed_permissions", "permissions_analyzed",
                            "unused_permissions", "undeclared_permissions"):
                    value = manifest.get(key)
                    if key not in entry and value is not None:
                        entry[key] = value
                return entry
        requested = self.requested_permissions(manifest)
        effective = self.effective_permissions(manifest)
        missing = [name for name in requested if name not in effective]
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
            "permissions": requested,
            "permissions_declared": bool(manifest.get("permissions_declared")),
            "needed_permissions": list(manifest.get("needed_permissions") or []),
            "permissions_analyzed": bool(manifest.get("permissions_analyzed")),
            "unused_permissions": list(manifest.get("unused_permissions") or []),
            "undeclared_permissions": list(
                manifest.get("undeclared_permissions") or []),
            "granted_permissions": [name for name in PERMISSIONS
                                    if name in effective],
            "missing_permissions": missing,
            "actions": [],
            "error": manifest.get("error") or "",
        }
        if ident:
            entry["enabled"] = (bool(entry["valid"])
                                and ident not in self._disabled_ids()
                                and not missing)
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
        if self.missing_permissions(manifest):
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
            missing = self.missing_permissions(manifest)
            if enabled and missing:
                return {"ok": False,
                        "error": "This plugin needs permissions: "
                                 + ", ".join(missing),
                        "missing_permissions": missing,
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

    def set_permissions(self, plugin_id, permissions,
                        confirmed=False) -> dict:
        """Replace the permissions the user granted to one plugin.

        Only permissions the manifest asks for can be granted; built-in
        plugins are trusted and cannot be edited. Every real change is
        confirmed by the user through a native dialog outside the page, so
        plugin code cannot silently grant itself anything. Revoking a
        permission the plugin needs unloads it until it is granted again.
        """
        ident = str(plugin_id or "").strip()
        with self._lock:
            if not self._manifests:
                self.discover()
            manifest = self._manifests.get(ident)
            if manifest is None:
                return {"ok": False, "error": "That plugin is not installed.",
                        "plugins": self.payload()["plugins"]}
            if manifest.get("builtin"):
                return {"ok": False,
                        "error": "Built-in plugins are trusted and their "
                                 "permissions cannot be changed.",
                        "plugins": self.payload()["plugins"]}
            offered = normalize_permissions(
                permissions if isinstance(permissions, (list, tuple, set))
                else [])
            requested = set(self.requested_permissions(manifest))
            clean = [name for name in offered if name in requested]
            grants = self._grants()
            current = list(grants.get(ident) or [])
            if clean != current and not confirmed:
                label = manifest.get("name") or ident
                added = [name for name in clean if name not in current]
                removed = [name for name in current if name not in clean]
                changes = ([f"+ {name}" for name in added]
                           + [f"- {name}" for name in removed])
                text = (
                    f'Plugin "{label}" ({ident}) wants to change its '
                    "permissions:\n\n" + "\n".join(changes)
                    + "\n\nOnly continue if you made this change in the "
                    "launcher's Plugins settings.")
                try:
                    allowed = bool(self._confirm(
                        "Nexi Launcher - plugin permissions", text))
                except Exception:  # noqa: BLE001 - fail closed
                    log.exception("plugins: permission confirmation failed")
                    allowed = False
                if not allowed:
                    return {"ok": False, "cancelled": True,
                            "error": "Permission change was cancelled.",
                            "plugins": self.payload()["plugins"]}
            if clean:
                grants[ident] = clean
            else:
                grants.pop(ident, None)
            self._write_grants(grants)
            if manifest.get("valid"):
                if self.missing_permissions(manifest):
                    self._unload_one(ident)
                elif (not self._is_off(ident) and ident not in self._modules
                      and ident not in self._contexts):
                    self._load_one(ident, manifest)
            data = self.payload()
            data["ok"] = True
            return data

    def set_manifest_permissions(self, plugin_id, permissions,
                                 confirmed=False) -> dict:
        """Replace the permission list a user plugin asks for in plugin.json.

        Built-in manifests ship with the launcher and stay read-only. Asking
        the user before rewriting a plugin's manifest protects against plugin
        code changing its own declaration silently; grants are pruned to the
        new list.
        """
        ident = str(plugin_id or "").strip()
        with self._lock:
            if not self._manifests:
                self.discover()
            manifest = self._manifests.get(ident)
            if manifest is None:
                return {"ok": False, "error": "That plugin is not installed.",
                        "plugins": self.payload()["plugins"]}
            if manifest.get("builtin"):
                return {"ok": False,
                        "error": "Built-in plugins are trusted and their "
                                 "permissions cannot be changed.",
                        "plugins": self.payload()["plugins"]}
            clean = normalize_permissions(
                permissions if isinstance(permissions, (list, tuple, set))
                else [])
            current = self.requested_permissions(manifest)
            if clean != current:
                if not confirmed:
                    label = manifest.get("name") or ident
                    added = [name for name in clean if name not in current]
                    removed = [name for name in current if name not in clean]
                    changes = ([f"+ {name}" for name in added]
                               + [f"- {name}" for name in removed])
                    text = (
                        f'Plugin "{label}" ({ident}) wants to change its '
                        "permission list in plugin.json:\n\n"
                        + "\n".join(changes)
                        + "\n\nOnly continue if you made this change in the "
                        "launcher's Plugins settings.")
                    try:
                        allowed = bool(self._confirm(
                            "Nexi Launcher - plugin permissions", text))
                    except Exception:  # noqa: BLE001 - fail closed
                        log.exception(
                            "plugins: permission list confirmation failed")
                        allowed = False
                    if not allowed:
                        return {"ok": False, "cancelled": True,
                                "error": "Permission change was cancelled.",
                                "plugins": self.payload()["plugins"]}
                folder = manifest.get("_folder")
                if folder is None:
                    return {"ok": False,
                            "error": "The plugin folder is missing.",
                            "plugins": self.payload()["plugins"]}
                path = Path(folder) / MANIFEST_NAME
                try:
                    data = json.loads(path.read_text(encoding="utf-8-sig"))
                    if not isinstance(data, dict):
                        raise ValueError("plugin.json must contain an object.")
                    data["permissions"] = clean
                    atomic_write_text(
                        path, json.dumps(data, ensure_ascii=False, indent=2)
                        + "\n")
                except (OSError, ValueError, TypeError) as exc:
                    return {"ok": False,
                            "error": f"Could not save plugin.json: {exc}",
                            "plugins": self.payload()["plugins"]}
                grants = self._grants()
                existing = list(grants.get(ident) or [])
                kept = [name for name in PERMISSIONS
                        if name in existing and name in clean]
                if kept != existing or (ident in grants and not kept):
                    if kept:
                        grants[ident] = kept
                    else:
                        grants.pop(ident, None)
                    self._write_grants(grants)
                return self.reload_plugin(ident)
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
            grants = self._grants()
            if ident in grants:
                grants.pop(ident, None)
                self._write_grants(grants)
            try:
                if folder is not None:
                    shutil.rmtree(folder)
            except OSError as exc:
                return {"ok": False,
                        "error": f"Could not delete the plugin: {exc}"}
            self._remove_avatar_files(ident)
            return self.payload()

    def import_zip(self, archive_path) -> dict:
        """Install or update a plugin from a .zip archive.

        The archive may hold ``plugin.json`` at its root or inside one top
        folder. Every member is checked before extraction so a malicious zip
        cannot escape the plugins directory. An existing user plugin with the
        same id is replaced; built-in plugins are left alone.
        """
        source = Path(str(archive_path or "")).expanduser()
        if not source.is_file():
            return {"ok": False,
                    "error": "The plugin archive was not found."}
        if source.suffix.lower() != ".zip":
            return {"ok": False,
                    "error": "Plugin archives must be .zip files."}
        try:
            if source.stat().st_size > ARCHIVE_MAX_SIZE:
                return {"ok": False,
                        "error": "The plugin archive is too large (max 64 MB)."}
        except OSError as exc:
            return {"ok": False,
                    "error": f"Could not read the plugin archive: {exc}"}
        log.info("plugins: importing archive %s", source)
        with self._lock:
            self.ensure_dir()
            temp = Path(tempfile.mkdtemp(prefix=".import-", dir=str(self.root)))
            try:
                payload = temp / "payload"
                payload.mkdir(parents=True, exist_ok=True)
                try:
                    archive = zipfile.ZipFile(source)
                except (OSError, zipfile.BadZipFile) as exc:
                    return {"ok": False,
                            "error": f"The plugin file is not a valid zip "
                                     f"archive: {exc}"}
                with archive:
                    infos = archive.infolist()
                    if len(infos) > ARCHIVE_MAX_ENTRIES:
                        return {"ok": False,
                                "error": "The plugin archive has too many "
                                         "files."}
                    total = 0
                    for info in infos:
                        if info.is_dir():
                            continue
                        mode = info.external_attr >> 16
                        if stat.S_ISLNK(mode):
                            continue
                        name = info.filename.replace("\\", "/")
                        if (name.startswith("__MACOSX/")
                                or name.endswith(".DS_Store")):
                            continue
                        if info.file_size > ARCHIVE_MAX_FILE:
                            return {"ok": False,
                                    "error": "A file in the plugin archive "
                                             "is too large (max 32 MB)."}
                        total += info.file_size
                        if total > ARCHIVE_MAX_TOTAL:
                            return {"ok": False,
                                    "error": "The plugin archive unpacks to "
                                             "more than 128 MB."}
                        target = _archive_target(payload, name)
                        if target is None:
                            continue
                        target.parent.mkdir(parents=True, exist_ok=True)
                        try:
                            with archive.open(info) as src, \
                                    open(target, "wb") as dst:
                                copied = 0
                                while True:
                                    chunk = src.read(256 * 1024)
                                    if not chunk:
                                        break
                                    copied += len(chunk)
                                    if copied > ARCHIVE_MAX_FILE:
                                        return {
                                            "ok": False,
                                            "error": "A file in the plugin "
                                                     "archive is too large "
                                                     "(max 32 MB)."}
                                    dst.write(chunk)
                        except (OSError, zipfile.BadZipFile) as exc:
                            return {
                                "ok": False,
                                "error": f"Could not unpack the plugin "
                                         f"archive: {exc}"}
                plugin_root = _archive_plugin_root(payload)
                if plugin_root is None:
                    return {"ok": False,
                            "error": "The archive does not contain a "
                                     "plugin.json manifest."}
                manifest = self._read_manifest(plugin_root)
                if manifest is None:
                    return {"ok": False,
                            "error": "The archive does not contain a valid "
                                     "plugin.json manifest."}
                if not manifest.get("valid"):
                    return {"ok": False,
                            "error": manifest.get("error")
                            or "The plugin manifest is not valid."}
                ident = str(manifest.get("id") or "")
                if not self._manifests:
                    self.discover()
                existing = self._manifests.get(ident)
                if existing and existing.get("builtin"):
                    return {"ok": False,
                            "error": f"\"{ident}\" ships with the launcher "
                                     "and cannot be replaced."}
                if existing:
                    old_folder = existing.get("_folder")
                    self._unload_one(ident)
                    self._manifests.pop(ident, None)
                    if old_folder is not None:
                        try:
                            old_path = Path(old_folder)
                            if old_path.exists():
                                shutil.rmtree(old_path)
                        except OSError as exc:
                            return {"ok": False,
                                    "error": "Could not replace the old "
                                             f"plugin: {exc}"}
                target = self.root / ident
                if target.exists():
                    try:
                        shutil.rmtree(target)
                    except OSError as exc:
                        return {"ok": False,
                                "error": "Could not install the plugin: "
                                         f"{exc}"}
                try:
                    shutil.move(str(plugin_root), str(target))
                except OSError as exc:
                    return {"ok": False,
                            "error": f"Could not install the plugin: {exc}"}
                data = self.refresh()
                data["imported"] = ident
                log.info("plugins: imported %s from %s", ident, source)
                return data
            finally:
                shutil.rmtree(temp, ignore_errors=True)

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
        """True when a plugin is switched off or lacks a needed permission."""
        if ident in self._disabled_ids():
            return True
        manifest = self._manifests.get(ident)
        return bool(manifest is not None
                    and self.missing_permissions(manifest))

    def call(self, plugin_id, action, payload=None) -> dict:
        ident = str(plugin_id or "").strip()
        name = str(action or "").strip()
        with self._lock:
            switched_off = ident in self._disabled_ids()
            manifest = self._manifests.get(ident)
            missing = (self.missing_permissions(manifest)
                       if manifest is not None else [])
            details = (self._actions.get(ident) or {}).get(name)
            error = self._errors.get(ident)
        if switched_off:
            return {"ok": False, "error": "That plugin is disabled."}
        if missing:
            return {"ok": False, "error": "That plugin needs permissions: "
                                          + ", ".join(missing)}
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
            missing = self.missing_permissions(manifest)
            if missing:
                return {"ok": False, "error": "That plugin needs permissions: "
                                              + ", ".join(missing)}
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
