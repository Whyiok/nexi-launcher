"""Bridge plumbing, settings storage and account storage."""

import inspect
import json
import os
import queue
import re
import shutil
import threading
import time
import uuid
from functools import wraps
from pathlib import Path

from .. import config
from .. import media
from ..config import (DATA_DIR, ELY_OAUTH_REDIRECT_DEFAULT, MC,
                      NEXI_BASE_URL_DEFAULT, NEXI_BASE_URL_LEGACY, PETS_DIR,
                      app_dir)
from ..game_options import normalize_defaults
from ..logging_setup import log
from ..net import (MIRROR_MODES, normalize_proxy, set_dns, set_mirror_mode,
                   set_mirror_notifier, set_proxy)
from ..secret_store import (protect_account,
                            store_needs_encryption, unprotect_store)
from ..util import (_read_json, atomic_write_text, open_in_system,
                    pick_file)


class BaseApi:
    RAM_MIN = 1
    RAM_MAX = 16
    EXCLUSIVE_API_TASKS = {
        "create": "create", "update_instance": "create",
        "duplicate_profile": "duplicate", "verify_files": "verify",
        "backup_worlds": "backup", "loader_install": "loaders",
        "_import_launcher_instance_folder": "import",
        "pick_modrinth_instance": "import", "pick_prism_instance": "import",
        "import_launcher_instance": "import",
        "import_modpack": "import", "import_modpack_upload": "import",
        "update_install": "update",        "zapret_apply": "zapret", "zapret_stop": "zapret",
        "shared_publish": "shared", "shared_join": "shared",
        "shared_sync": "shared", "shared_auto_sync": "shared",
        "modpack_install": "modpack", "modpack_update": "modpack",
        "world_action": "backup", "world_restore": "backup",
        "world_import": "backup", "world_export": "backup",
        "vcs_snapshot": "snapshot", "vcs_restore": "snapshot",
        "vcs_delete": "snapshot", "vcs_sync": "snapshot",
        "vcs_pull": "snapshot",
    }
    THEMES = ("mint", "orange", "indigo", "white", "red", "yellow", "custom")
    # The rail is dragged by its edge; these keep the saved width inside the
    # same range the pointer is clamped to in the UI.
    SIDE_MIN_WIDTH = 46
    SIDE_MAX_WIDTH = 380
    SIDE_DEFAULT_WIDTH = 232

    @property
    def busy(self):
        lock = getattr(self, "_lock", None)
        if lock is None:
            return getattr(self, "_busy_value", "")
        with lock:
            if self._exclusive_task_token:
                return self._exclusive_task_name
            if self._content_tasks:
                return list(self._content_tasks.values())[-1]
            return self._busy_value

    @busy.setter
    def busy(self, value):
        self._busy_value = str(value or "")
    DESIGNS = ("classic", "material")
    NAV_POSITIONS = ("top", "left")
    BUILDS_POSITIONS = ("side", "profiles")
    PETS = ("axi",)
    # Custom companions are pictures the user adds from disk. They live in
    # PETS_DIR and are referenced by a generated, safe file name.
    CUSTOM_PET_LIMIT = 24
    CUSTOM_PET_KINDS = {
        ".png", ".jpg", ".jpeg", ".jfif", ".webp", ".bmp", ".avif", ".gif",
    }
    CUSTOM_PET_RE = re.compile(
        r"^custom-[0-9a-f]{32}\.(?:png|jpe?g|jfif|webp|bmp|avif|gif)$", re.I)

    def __init__(self):
        self.instances = []
        self.selected_slug = str(self._saved("instance", "") or "")
        order = self._saved("instance_order", [])
        self.instance_order = ([str(slug) for slug in order if str(slug or "")]
                               if isinstance(order, list) else [])
        self.player = str(self._saved("player", "Player") or "Player")
        try:
            ram = int(self._saved("ram", 2) or 2)
        except (TypeError, ValueError):
            ram = 2
        self.ram = max(self.RAM_MIN, min(self.RAM_MAX, ram))
        try:
            default_ram = int(self._saved("default_ram", 2) or 2)
        except (TypeError, ValueError):
            default_ram = 2
        self.default_ram = max(self.RAM_MIN, min(self.RAM_MAX, default_ram))
        # Chosen on the first-run screen, inherited by every new profile.
        defaults = self._saved("default_game_options", None)
        self.default_game_options = (normalize_defaults(defaults)
                                     if isinstance(defaults, dict) else None)
        theme = str(self._saved("theme", "mint") or "mint").strip().lower()
        self.theme = theme if theme in self.THEMES else "mint"
        # Custom accent color for the "custom" theme
        self.custom_color = str(self._saved("custom_color", "#5cd6a4") or "#5cd6a4")
        # "classic" is Nexi's own look; "material" applies Google's Material 3
        # shapes, tonal surfaces and typography on top of the same accents.
        design = str(self._saved("design", "classic") or "classic").strip().lower()
        self.design = design if design in self.DESIGNS else "classic"
        mode = str(self._saved("color_mode", "dark") or "dark").strip().lower()
        self.color_mode = mode if mode in ("dark", "light") else "dark"
        language = str(self._saved("language", "en") or "en").strip().lower()
        self.language = language if language in ("en", "ru") else "en"
        # Where the main tabs sit: the usual top bar or the builds rail on the
        # left, with the profile avatars pinned below the builds.
        nav_position = str(
            self._saved("nav_position", "top") or "top").strip().lower()
        self.nav_position = (nav_position
                             if nav_position in self.NAV_POSITIONS else "top")
        # The left rail opens with labels by default; it can still be dragged
        # down to the icon-only column.
        self.side_expanded = bool(self._saved("side_expanded", True))
        try:
            side_width = int(self._saved(
                "side_width",
                self.SIDE_DEFAULT_WIDTH if self.side_expanded
                else self.SIDE_MIN_WIDTH))
        except (TypeError, ValueError):
            side_width = (self.SIDE_DEFAULT_WIDTH if self.side_expanded
                          else self.SIDE_MIN_WIDTH)
        self.side_width = max(self.SIDE_MIN_WIDTH,
                              min(self.SIDE_MAX_WIDTH, side_width))
        # Builds live in the left rail by default, or inside the Profiles tab
        # when the user prefers a clean rail.
        builds_position = str(
            self._saved("builds_position", "side") or "side").strip().lower()
        self.builds_position = (builds_position
                                if builds_position in self.BUILDS_POSITIONS
                                else "side")
        # Optional folder used as the build-version cloud: usually the local
        # Google Drive (or OneDrive) folder that Drive for desktop keeps in
        # sync. Only the path is stored; credentials stay with Drive itself.
        self.vcs_folder = str(self._saved("vcs_folder", "") or "")
        # Nexi site used by the "Nexi" account method. Only the address is a
        # preference; the account token lives in accounts.json.
        nexi = self._saved("nexi", {})
        if not isinstance(nexi, dict):
            nexi = {}
        self.nexi_base_url = str(nexi.get("base_url")
                                 or NEXI_BASE_URL_DEFAULT).strip().rstrip("/")
        # Older builds saved the loopback address as the default, which only
        # works on the machine that hosts the site. Move those installs to the
        # shared LAN address so friends can sign in too.
        nexi_migrated = self.nexi_base_url in NEXI_BASE_URL_LEGACY
        if nexi_migrated:
            self.nexi_base_url = NEXI_BASE_URL_DEFAULT
        self._nexi_pending = None
        self._nexi_login_thread = None
        self._nexi_login_stop = threading.Event()
        # Companion shown in the top bar; purely cosmetic. Custom companions
        # are pictures the user adds from disk; they are stored in PETS_DIR.
        stored_pets = self._saved("custom_pets", [])
        self.custom_pets = self._normalize_custom_pets(stored_pets)
        pet = str(self._saved("pet", "axi") or "axi").strip().lower()
        self.pet = pet if self._pet_known(pet) else "axi"
        # First-run setup is shown until the user finishes or skips it.
        self._onboarded = bool(self._saved("onboarded", False))
        self.java_path = str(self._saved("java", "") or "")
        config.JAVA_OVERRIDE = self.java_path
        # Home background: {"file", "name", "kind"} or {} for the panorama.
        background = self._saved("background", {})
        self._background = background if isinstance(background, dict) else {}
        history = self._saved("background_history", [])
        self._background_history = history if isinstance(history, list) else []
        # DPI bypass: only the folder and preset name, never any credentials.
        zapret = self._saved("zapret", {})
        if not isinstance(zapret, dict):
            zapret = {}
        self._zapret = zapret
        self._zapret_path = str(zapret.get("path", "") or "")
        self._zapret_preset = str(zapret.get("preset", "") or "")
        self._zapret_auto = zapret.get("auto") is True
        # Mirror policy: "auto" falls back to BMCLAPI when a host is blocked,
        # "always" skips the official host, "never" keeps it for the bypass.
        mirror = str(self._saved("mirror", "auto") or "auto").strip().lower()
        self.mirror = mirror if mirror in MIRROR_MODES else "auto"
        set_mirror_mode(self.mirror)
        # Proxy and custom DNS for the launcher's own connections only.
        try:
            self.proxy = normalize_proxy(self._saved("proxy", ""))
        except ValueError:
            self.proxy = ""
        set_proxy(self.proxy)
        self.dns = set_dns(self._saved("dns", ""))
        ms = self._saved("ms", {})
        if not isinstance(ms, dict):
            ms = {}
        # Account tokens live in accounts.json, never in settings.json, and
        # only as encrypted blobs (secret_store), so that file is safe to copy
        # or share. No third-party API keys are stored at all.
        stored = self._read_accounts_file()
        self._accounts = self._load_accounts(ms, stored)
        ids = {account["id"] for account in self._accounts}
        saved_active = str((stored or {}).get("active_account")
                           or self._saved("active_account", "") or "")
        self._active_account_id = saved_active if saved_active in ids \
            else (self._accounts[0]["id"] if self._accounts else "")
        active_account = self._active_account()
        if active_account is not None and active_account["type"] == "offline":
            self.player = active_account["name"]
        self._ms_device_stop = threading.Event()
        self._ms_device_thread = None
        ely = self._saved("ely", {})
        if not isinstance(ely, dict):
            ely = {}
        oauth = ely.get("oauth")
        if not isinstance(oauth, dict):
            oauth = {}
        self._ely_oauth_client_id = str(oauth.get("client_id", "") or "")
        stored_ely = (stored or {}).get("ely")
        stored_ely = stored_ely if isinstance(stored_ely, dict) else {}
        self._ely_oauth_secret = str(stored_ely.get("client_secret", "")
                                     or oauth.get("client_secret", "") or "")
        self._ely_oauth_redirect = str(
            oauth.get("redirect_uri", "") or ELY_OAUTH_REDIRECT_DEFAULT)
        self._ely_oauth_stop = threading.Event()
        self._ely_oauth_thread = None
        # Attributes starting with "_" are skipped by pywebview when it builds
        # the JS bridge, so internal queues/events never get exposed.
        self._events = queue.Queue()
        # The first automatic mirror fallback shows the two-option prompt.
        set_mirror_notifier(self._mirror_fallback_event)
        self._log_queue = queue.Queue()
        self.busy = ""
        self._cancel_event = None
        self._lock = threading.RLock()
        self._content_tasks = {}
        self._content_task_keys = {}
        self._task_queue = []
        self._task_sequence = 0
        self._exclusive_task_token = ""
        self._exclusive_task_name = ""
        self._exclusive_task_owner = None
        self._launching = set()
        self._game_processes = {}
        self._game_stop_requested = set()
        self._game_lock = threading.RLock()
        self._log_path = None
        self._log_pos = 0
        self._game_log_path = None
        self._game_log_pos = 0
        if (stored is None or self._settings_has_secrets()
                or getattr(self, "_accounts_store_needs_rewrite", False)):
            # First run of this layout, an older settings.json still holds
            # tokens, or the token store was written before encryption:
            # write it back to accounts.json and scrub the settings file.
            self._save_accounts()
            self._save()
            self._scrub_legacy_settings()
        if nexi_migrated:
            self._save()
        self.refresh_instances(select=self.selected_slug)
        self._adopt_previous_sessions()
        self._install_trace()
        log.info("api ready: player=%r ram=%s default_ram=%s java=%r "
                 "instance=%r profiles=%d accounts=%d active=%r",
                 self.player, self.ram, self.default_ram,
                 self.java_path or "(auto)", self.selected_slug,
                 len(self.instances), len(self._accounts),
                 self._account_label())
        # Tells the site that the launcher is open, not only that a game runs.
        self._nexi_presence_stop = threading.Event()
        self._nexi_presence_thread = threading.Thread(
            target=self._nexi_presence_heartbeat, name="nexi-presence",
            daemon=True)
        self._nexi_presence_thread.start()

    @staticmethod
    def _queued_exclusive(task):
        """Serialize an API operation against every folder reservation."""
        def decorate(func):
            @wraps(func)
            def wrapped(self, *args, **kwargs):
                with self._lock:
                    nested = (bool(self._exclusive_task_token)
                              and self._exclusive_task_owner
                              == threading.get_ident())
                if nested:
                    return func(self, *args, **kwargs)
                token = self._exclusive_task_start(task)
                try:
                    return func(self, *args, **kwargs)
                finally:
                    self._exclusive_task_finish(token)
            return wrapped
        return decorate

    def _install_trace(self):
        """Log every bridged call: if the UI hangs, the log shows the culprit."""
        for name, func in inspect.getmembers(type(self), inspect.isfunction):
            if name.startswith("_") or name in {
                    "poll", "log_js", "ely_login",
                    "nexi_login", "nexi_verify", "nexi_handle_link",
                    "nexi_link_start", "nexi_link_account",
                    "set_proxy",
                    "logs_open", "logs_read", "network_log"}:
                # ely_login/nexi_login receive a password; never write it to
                # the log. nexi_verify takes
                # the e-mail code; the nexi_link* calls carry a short-lived
                # one-time link token. logs_read/network_log are polled every
                # second: tracing them would grow launcher.log forever with
                # their own entries (the log panel tails the file, so it would
                # scroll non-stop).
                continue
            task = self.EXCLUSIVE_API_TASKS.get(name)
            if task:
                func = self._queued_exclusive(task)(func)
            setattr(self, name, self._make_traced(name, func))

    def _make_traced(self, name, func):
        def wrapper(*args, **kwargs):
            shown = ", ".join(repr(arg) for arg in args)
            if len(shown) > 200:
                shown = shown[:200] + "…"
            started = time.monotonic()
            log.debug("call %s(%s)", name, shown)
            try:
                result = func(self, *args, **kwargs)
            except Exception:
                log.exception("call %s failed after %.2fs", name,
                              time.monotonic() - started)
                raise
            log.debug("done %s in %.2fs", name, time.monotonic() - started)
            return result
        return wrapper

    def log_js(self, message):
        """Diagnostics and uncaught JS errors forwarded by the page."""
        log.warning("page: %s", str(message)[:4000])
        return {"ok": True}

    def _event(self, kind, **payload):
        payload["t"] = kind
        # The page drains a few hundred events every 160 ms; a small cap keeps
        # a stalled page from ballooning memory with queued game log lines.
        if self._events.qsize() < 4000:
            self._events.put(payload)

    def _mirror_fallback_event(self, host, mirror=""):
        """Ask the page to offer a permanent mirror-or-bypass choice."""
        self._event("mirror", host=str(host), mirror=str(mirror))

    def _busy_event_locked(self, task=""):
        """Publish the active-task snapshot while the scheduler lock is held."""
        active = list(dict.fromkeys(self._content_tasks.values()))
        current = (self._exclusive_task_name if self._exclusive_task_token
                   else (active[-1] if active else ""))
        self.busy = current
        visible = active + ([current] if current and current not in active else [])
        self._event("busy", task=current or task, on=bool(current),
                    active=visible)

    def _dispatch_task_queue_locked(self):
        """Admit folder-independent content until the next exclusive ticket."""
        if self._exclusive_task_token:
            return
        index = 0
        while index < len(self._task_queue):
            entry = self._task_queue[index]
            if entry["mode"] == "exclusive":
                # An exclusive operation cannot overlap any content write.
                # Content requests submitted after this ticket must not pass it.
                if self._content_tasks:
                    return
                self._task_queue.pop(index)
                self._exclusive_task_token = entry["token"]
                self._exclusive_task_name = entry["task"]
                self._exclusive_task_owner = entry["owner"]
                self._busy_event_locked(entry["task"])
                entry["ready"].set()
                return
            key = entry["key"]
            if key in self._content_task_keys.values():
                # A same-folder task waits, but another folder before the next
                # exclusive ticket may be admitted without blocking it.
                index += 1
                continue
            self._task_queue.pop(index)
            self._content_tasks[entry["token"]] = entry["task"]
            self._content_task_keys[entry["token"]] = key
            self._busy_event_locked(entry["task"])
            entry["ready"].set()

    def _wait_for_idle(self):
        """Wait for current work to finish; new work should use task_start."""
        while True:
            with self._lock:
                if (not self.busy and not self._content_tasks
                        and not self._exclusive_task_token):
                    return
            time.sleep(0.05)

    def _exclusive_task_start(self, task):
        """Queue exclusive work behind earlier tickets and content tasks."""
        ready = threading.Event()
        token = uuid.uuid4().hex
        with self._lock:
            self._task_sequence += 1
            self._task_queue.append({
                "ticket": self._task_sequence, "mode": "exclusive",
                "token": token, "task": str(task), "ready": ready,
                "owner": threading.get_ident(),
            })
            self._dispatch_task_queue_locked()
        ready.wait()
        return token

    def _exclusive_task_finish(self, token, task=""):
        if not token:
            return
        with self._lock:
            if self._exclusive_task_token == token:
                self._exclusive_task_token = ""
                self._exclusive_task_name = ""
                self._exclusive_task_owner = None
                self._busy_event_locked(task)
                self._dispatch_task_queue_locked()

    def _content_task_start(self, task, root, kind):
        """Run distinct content folders together; queue same-folder writes."""
        key = (str(Path(root).resolve()), str(kind))
        ready = threading.Event()
        token = uuid.uuid4().hex
        with self._lock:
            self._task_sequence += 1
            self._task_queue.append({
                "ticket": self._task_sequence, "mode": "content",
                "token": token, "task": str(task), "key": key,
                "ready": ready,
            })
            self._dispatch_task_queue_locked()
        ready.wait()
        return token, key

    def _content_task_finish(self, reservation):
        """Release a folder reservation and schedule the next waiting task."""
        if not reservation:
            return
        token, _key = reservation
        with self._lock:
            self._content_tasks.pop(token, None)
            self._content_task_keys.pop(token, None)
            self._busy_event_locked()
            self._dispatch_task_queue_locked()

    def _status(self, screen, text, error=False):
        self._event("status", screen=screen, text=str(text), error=bool(error))

    def _log(self, channel, line):
        self._event("log", channel=channel, line=str(line))

    def _progress(self, done, total):
        self._event("progress", value=int(done), total=int(total))

    def _stream_log(self, channel):
        def log(text):
            self._log(channel, text)
        return log

    def _saved(self, key, default):
        for path in (Path(self._settings_path()), app_dir() / "settings.json"):
            data = _read_json(path)
            if not isinstance(data, dict):
                continue
            return data.get(key, default)
        return default

    @staticmethod
    def _settings_path():
        return DATA_DIR / "settings.json"

    @staticmethod
    def _accounts_path():
        return DATA_DIR / "accounts.json"

    def _read_accounts_file(self):
        """The account store: one entry per signed-in account.

        Secrets are decrypted on the way in; if the file still holds plaintext
        values (an older build, or a store written before encryption was
        available) the migration flag makes the caller rewrite it.
        """
        data = _read_json(self._accounts_path())
        if not isinstance(data, dict):
            return None
        self._accounts_store_needs_rewrite = store_needs_encryption(data)
        return unprotect_store(data)

    def _save_accounts(self):
        """Write tokens to accounts.json, away from settings.json."""
        data = {
            "accounts": [
                {key: value for key, value in protect_account(account).items()
                 if not key.startswith("_")}
                for account in self._accounts],
            "active_account": self._active_account_id,
        }
        try:
            atomic_write_text(self._accounts_path(),
                              json.dumps(data, indent=2))
        except OSError:
            pass

    def _settings_has_secrets(self):
        """True while any settings.json still carries account tokens."""
        found = False
        for path in (Path(self._settings_path()), app_dir() / "settings.json"):
            data = _read_json(path)
            if not isinstance(data, dict):
                continue
            if data.get("accounts") or data.get("active_account"):
                found = True
            ely = data.get("ely") if isinstance(data.get("ely"), dict) else {}
            if any(ely.get(key) for key in (
                    "access_token", "client_token", "refresh_token", "profile")):
                found = True
            oauth = ely.get("oauth")
            if isinstance(oauth, dict) and oauth.get("client_secret"):
                found = True
            ms = data.get("ms") if isinstance(data.get("ms"), dict) else {}
            if any(ms.get(key) for key in (
                    "refresh_token", "access_token", "profile", "xuid")):
                found = True
        return found

    def _scrub_legacy_settings(self):
        """Remove tokens from an old settings.json left next to the exe."""
        path = app_dir() / "settings.json"
        if path.resolve() == Path(self._settings_path()).resolve():
            return
        data = _read_json(path)
        if not isinstance(data, dict):
            return
        changed = False
        for key in ("accounts", "active_account"):
            if key in data:
                data.pop(key)
                changed = True
        ms = data.get("ms")
        if isinstance(ms, dict):
            for key in ("refresh_token", "access_token", "profile", "xuid"):
                if key in ms:
                    ms.pop(key)
                    changed = True
        ely = data.get("ely")
        if isinstance(ely, dict):
            for key in ("access_token", "client_token", "refresh_token",
                        "profile"):
                if key in ely:
                    ely.pop(key)
                    changed = True
            oauth = ely.get("oauth")
            if isinstance(oauth, dict) and "client_secret" in oauth:
                oauth.pop("client_secret")
                changed = True
        if changed:
            try:
                atomic_write_text(path, json.dumps(data, indent=2))
            except OSError:
                pass

    @staticmethod
    def _normalize_account(item):
        if not isinstance(item, dict):
            return None
        kind = str(item.get("type", "") or "")
        if kind not in ("microsoft", "ely", "offline", "nexi"):
            return None
        name = str(item.get("name", "") or "").strip()[:16]
        account = {
            "id": str(item.get("id", "") or uuid.uuid4().hex),
            "type": kind,
            "name": name or "Player",
            "uuid": str(item.get("uuid", "") or ""),
        }
        if kind == "microsoft":
            account["refresh_token"] = str(
                item.get("refresh_token", "") or "")
            account["xuid"] = str(item.get("xuid", "") or "")
        elif kind == "ely":
            account["access_token"] = str(
                item.get("access_token", "") or "")
            account["client_token"] = str(
                item.get("client_token", "") or "")
            account["refresh_token"] = str(
                item.get("refresh_token", "") or "")
            account["kind"] = str(item.get("kind", "") or "")
        elif kind == "nexi":
            # Nexi site account: the signed token, the public profile and the
            # Minecraft identity linked to it on the site.
            account["token"] = str(item.get("token", "") or "")
            account["nexi_id"] = str(item.get("nexi_id", "") or "")
            account["account_name"] = str(
                item.get("account_name", "") or "")
            account["username"] = str(item.get("username", "") or "")
            account["email"] = str(item.get("email", "") or "")
            mc = item.get("mc")
            mc = mc if isinstance(mc, dict) else {}
            account["mc"] = {
                "type": str(mc.get("type") or "offline").strip().lower(),
                "label": str(mc.get("label") or ""),
                "name": str(mc.get("name") or "")[:16],
                "uuid": str(mc.get("uuid") or "").lower(),
                "custom": bool(mc.get("custom")),
                "linked_at": mc.get("linked_at") or None,
            }
        variant = str(item.get("skin_variant", "") or "")
        if variant in ("classic", "slim"):
            account["skin_variant"] = variant
        return account

    def _load_accounts(self, legacy_ms, stored=None):
        """Load the account list (accounts.json first, then old settings)."""
        raw = None
        if isinstance(stored, dict):
            raw = stored.get("accounts")
        if not isinstance(raw, list):
            raw = self._saved("accounts", None)
        if isinstance(raw, list):
            accounts = []
            for item in raw:
                account = self._normalize_account(item)
                if account is not None:
                    accounts.append(account)
            return accounts
        accounts = []
        profile = legacy_ms.get("profile")
        profile = profile if isinstance(profile, dict) else {}
        if profile.get("id") and legacy_ms.get("refresh_token"):
            accounts.append({
                "id": uuid.uuid4().hex, "type": "microsoft",
                "name": str(profile.get("name", "") or ""),
                "uuid": str(profile.get("id", "") or ""),
                "refresh_token": str(legacy_ms.get("refresh_token", "") or ""),
                "xuid": str(legacy_ms.get("xuid", "") or "")})
        ely = self._saved("ely", {})
        if not isinstance(ely, dict):
            ely = {}
        ely_profile = ely.get("profile")
        ely_profile = ely_profile if isinstance(ely_profile, dict) else {}
        if ely_profile.get("id") and ely.get("access_token"):
            accounts.append({
                "id": uuid.uuid4().hex, "type": "ely",
                "name": str(ely_profile.get("name", "") or ""),
                "uuid": str(ely_profile.get("id", "") or ""),
                "access_token": str(ely.get("access_token", "") or ""),
                "client_token": str(ely.get("client_token", "") or ""),
                "refresh_token": str(ely.get("refresh_token", "") or ""),
                "kind": str(ely.get("kind", "") or "")})
        if not accounts:
            accounts.append({"id": uuid.uuid4().hex, "type": "offline",
                             "name": self.player, "uuid": ""})
        return accounts

    def _account_by_id(self, account_id):
        account_id = str(account_id or "")
        for account in self._accounts:
            if account["id"] == account_id:
                return account
        return None

    def _active_account(self):
        return self._account_by_id(self._active_account_id)

    def _offline_unlocked(self):
        """Offline accounts are only offered after a Microsoft sign-in."""
        return any(account.get("type") == "microsoft"
                   for account in getattr(self, "_accounts", []) or [])

    def _account_for_profile(self, kind, profile_id):
        profile_id = str(profile_id or "")
        for account in self._accounts:
            if account["type"] == kind and account["uuid"] == profile_id:
                return account
        return None

    def _account_public(self, account):
        public = {
            "id": account["id"],
            "type": account["type"],
            "name": account["name"],
            "uuid": account.get("uuid", ""),
            "active": account["id"] == self._active_account_id,
            "signed_in": account["type"] == "offline" or (
                account["type"] == "nexi" and bool(account.get("token")))
            or bool(account.get("uuid")
                    and (account.get("refresh_token")
                         or account.get("access_token"))),
        }
        if account["type"] == "nexi":
            handle_name = (account.get("username") or account.get("nexi_id")
                           or account.get("account_name") or "")
            public["nexi_id"] = str(account.get("nexi_id", "") or "")
            public["handle"] = f"@{handle_name}" if handle_name else ""
            public["mc"] = dict(account.get("mc") or {})
        return public

    def _account_label(self):
        account = self._active_account()
        if account is None:
            return "offline"
        return f'{account["name"]} ({account["type"]})'

    def _upsert_account(self, account):
        """Store an account and make it active; returns the stored entry."""
        if account.get("type") == "nexi":
            # Two site accounts can share a Minecraft UUID (both may use the
            # same offline nickname), so match them by their Nexi ID.
            existing = next(
                (item for item in self._accounts
                 if item.get("type") == "nexi"
                 and item.get("nexi_id") == account.get("nexi_id")), None)
        else:
            existing = self._account_for_profile(
                account["type"], account.get("uuid", ""))
        if existing is not None:
            existing.update(account)
            stored = existing
        else:
            if not account.get("id"):
                account["id"] = uuid.uuid4().hex
            self._accounts.append(account)
            stored = account
        self._active_account_id = stored["id"]
        return stored

    def _save(self):
        # settings.json keeps preferences only; account tokens go to
        # accounts.json (_save_accounts), encrypted.
        data = {"player": self.player, "ram": int(self.ram),
                "default_ram": int(self.default_ram),
                "theme": self.theme,
                "custom_color": self.custom_color,
                "design": self.design,
                "color_mode": self.color_mode,
                "language": self.language,
                "nav_position": self.nav_position,
                "side_expanded": self.side_expanded,
                "side_width": self.side_width,
                "builds_position": self.builds_position,
                "vcs_folder": self.vcs_folder,
                "pet": self.pet,
                "custom_pets": self.custom_pets,
                "onboarded": bool(self._onboarded),
                "java": self.java_path,
                "instance": self.selected_slug,
                "instance_order": self.instance_order,
                "background": self._background,
                "background_history": self._background_history,
                "mirror": self.mirror,
                "proxy": self.proxy,
                "dns": self.dns,
                "zapret": {"path": self._zapret_path,
                           "preset": self._zapret_preset,
                           "auto": bool(self._zapret_auto)},
                "nexi": {"base_url": self.nexi_base_url},
                "ely": {"oauth": {
                    "client_id": self._ely_oauth_client_id,
                    "redirect_uri": self._ely_oauth_redirect}}}
        if isinstance(self.default_game_options, dict):
            data["default_game_options"] = normalize_defaults(
                self.default_game_options)
        try:
            Path(self._settings_path()).parent.mkdir(parents=True,
                                                      exist_ok=True)
            atomic_write_text(self._settings_path(),
                              json.dumps(data, indent=2))
        except OSError:
            pass
        self._save_accounts()

    def on_close(self):
        self._save()

    def set_default_ram(self, value):
        try:
            value = int(value)
        except (TypeError, ValueError):
            value = self.default_ram
        self.default_ram = max(self.RAM_MIN, min(self.RAM_MAX, value))
        self._save()
        return {"state": self.state()}

    def set_theme(self, theme):
        theme = str(theme or "").strip().lower()
        if theme not in self.THEMES:
            return {"ok": False, "error": "Unknown theme.",
                    "state": self.state()}
        with self._lock:
            self.theme = theme
            self._save()
        log.info("Theme: %s", theme)
        return {"ok": True, "state": self.state()}

    def set_custom_color(self, color):
        color = str(color or "").strip()
        # Basic hex color validation
        if not color.startswith("#") or len(color) not in (4, 7):
            return {"ok": False, "error": "Invalid color format.",
                    "state": self.state()}
        with self._lock:
            self.custom_color = color
            self._save()
        log.info("Custom color: %s", color)
        return {"ok": True, "state": self.state()}

    def set_design(self, design):
        design = str(design or "").strip().lower()
        if design not in self.DESIGNS:
            return {"ok": False, "error": "Unknown design.",
                    "state": self.state()}
        with self._lock:
            self.design = design
            self._save()
        log.info("Design: %s", design)
        return {"ok": True, "state": self.state()}

    def set_color_mode(self, mode):
        mode = str(mode or "").strip().lower()
        if mode not in ("dark", "light"):
            return {"ok": False, "error": "Unknown colour mode.",
                    "state": self.state()}
        with self._lock:
            self.color_mode = mode
            self._save()
        log.info("Colour mode: %s", mode)
        return {"ok": True, "state": self.state()}

    def set_side_expanded(self, expanded):
        with self._lock:
            self.side_expanded = bool(expanded)
            self.side_width = (self.SIDE_DEFAULT_WIDTH if self.side_expanded
                               else self.SIDE_MIN_WIDTH)
            self._save()
        log.info("Side rail expanded: %s", self.side_expanded)
        return {"ok": True, "state": self.state()}

    def set_side_width(self, width):
        try:
            value = int(width)
        except (TypeError, ValueError):
            return {"ok": False, "error": "Invalid sidebar width.",
                    "state": self.state()}
        value = max(self.SIDE_MIN_WIDTH, min(self.SIDE_MAX_WIDTH, value))
        with self._lock:
            self.side_width = value
            # The labelled layout needs room for the avatars plus text.
            self.side_expanded = value >= 120
            self._save()
        log.info("Side rail width: %s", self.side_width)
        return {"ok": True, "state": self.state()}

    def set_builds_position(self, position):
        position = str(position or "").strip().lower()
        if position not in self.BUILDS_POSITIONS:
            return {"ok": False, "error": "Unknown builds position.",
                    "state": self.state()}
        with self._lock:
            self.builds_position = position
            self._save()
        log.info("Builds position: %s", position)
        return {"ok": True, "state": self.state()}

    def set_nav_position(self, position):
        position = str(position or "").strip().lower()
        if position not in self.NAV_POSITIONS:
            return {"ok": False, "error": "Unknown tab position.",
                    "state": self.state()}
        with self._lock:
            self.nav_position = position
            self._save()
        log.info("Tab position: %s", position)
        return {"ok": True, "state": self.state()}

    def set_language(self, language):
        language = str(language or "").strip().lower()
        if language not in ("en", "ru"):
            return {"ok": False, "error": "Unknown language.",
                    "state": self.state()}
        with self._lock:
            self.language = language
            self._save()
        log.info("Language: %s", language)
        return {"ok": True, "state": self.state()}

    @classmethod
    def _custom_pet_path(cls, identifier):
        """Resolve a generated custom-pet name to a stored picture."""
        name = str(identifier or "")
        if not cls.CUSTOM_PET_RE.match(name):
            return None
        path = PETS_DIR / name
        try:
            return path if path.is_file() else None
        except OSError:
            return None

    def _normalize_custom_pets(self, stored):
        """Keep only entries whose picture still exists on disk."""
        if not isinstance(stored, list):
            return []
        pets = []
        seen = set()
        for item in stored:
            if not isinstance(item, dict):
                continue
            identifier = str(item.get("id") or "")
            if identifier in seen or self._custom_pet_path(identifier) is None:
                continue
            seen.add(identifier)
            name = str(item.get("name") or "").strip()
            pets.append({"id": identifier,
                         "name": (name or Path(identifier).stem)[:60]})
            if len(pets) >= self.CUSTOM_PET_LIMIT:
                break
        return pets

    def _pet_known(self, identifier):
        identifier = str(identifier or "")
        return (identifier in self.PETS
                or (any(pet["id"] == identifier for pet in self.custom_pets)
                    and self._custom_pet_path(identifier) is not None))

    def _custom_pets_payload(self):
        payload = []
        for pet in self.custom_pets:
            path = self._custom_pet_path(pet["id"])
            if path is None:
                continue
            payload.append({"id": pet["id"], "name": pet["name"],
                            "url": media.url_for(path)})
        return payload

    def pet_pick(self):
        """Native picker that copies a picture in as a custom companion."""
        if os.name != "nt":
            return {"ok": False,
                    "error": "The companion picker needs Windows."}
        if len(self.custom_pets) >= self.CUSTOM_PET_LIMIT:
            return {"ok": False, "error": "Too many companions."}
        try:
            picked = pick_file(
                "Select a companion picture",
                (("Pictures",
                  "*.png;*.jpg;*.jpeg;*.jfif;*.webp;*.bmp;*.avif;*.gif"),
                 ("All files", "*.*")))
        except OSError as exc:
            return {"ok": False,
                    "error": f"Could not open the file picker: {exc}"}
        picked = picked.strip().strip('"')
        if not picked:
            return {"ok": False, "cancelled": True}
        source = Path(picked)
        suffix = source.suffix.lower()
        if suffix not in self.CUSTOM_PET_KINDS:
            return {"ok": False,
                    "error": "Pick a PNG, JPG, WEBP, BMP, AVIF or GIF file."}
        if not source.is_file():
            return {"ok": False, "error": "The selected file was not found."}
        identifier = f"custom-{uuid.uuid4().hex}{suffix}"
        try:
            PETS_DIR.mkdir(parents=True, exist_ok=True)
            shutil.copy2(source, PETS_DIR / identifier)
        except OSError as exc:
            return {"ok": False,
                    "error": f"Could not copy the companion: {exc}"}
        name = (source.stem.strip() or "Companion")[:60]
        with self._lock:
            self.custom_pets.append({"id": identifier, "name": name})
            self.pet = identifier
            self._save()
        log.info("Companion added: %s", name)
        return {"ok": True, "state": self.state()}

    def set_pet(self, pet):
        pet = str(pet or "").strip().lower()
        if not self._pet_known(pet):
            return {"ok": False, "error": "Unknown companion.",
                    "state": self.state()}
        with self._lock:
            self.pet = pet
            self._save()
        log.info("Companion: %s", pet)
        return {"ok": True, "state": self.state()}

    def pet_remove(self, pet):
        """Forget a custom companion and delete its stored picture."""
        pet = str(pet or "").strip()
        if pet in self.PETS:
            return {"ok": False,
                    "error": "Built-in companions cannot be removed.",
                    "state": self.state()}
        if not any(item["id"] == pet for item in self.custom_pets):
            return {"ok": False, "error": "Unknown companion.",
                    "state": self.state()}
        path = self._custom_pet_path(pet)
        with self._lock:
            self.custom_pets = [item for item in self.custom_pets
                                if item["id"] != pet]
            if self.pet == pet:
                self.pet = "axi"
            self._save()
        if path is not None:
            try:
                path.unlink()
            except OSError as exc:
                log.warning("Could not delete companion file %s: %s",
                            path, exc)
        log.info("Companion removed: %s", pet)
        return {"ok": True, "state": self.state()}

    def complete_onboarding(self):
        """Remember that the first-run setup was finished (or skipped)."""
        with self._lock:
            self._onboarded = True
            self._save()
        log.info("First-run setup completed")
        return {"ok": True, "state": self.state()}

    def set_java(self, path):
        path = str(path or "").strip()
        if path:
            target = Path(path)
            if target.is_dir():
                names = ("javaw.exe", "java.exe") if os.name == "nt" \
                    else ("java",)
                found = next((target / "bin" / name for name in names
                              if (target / "bin" / name).is_file()), None)
                if found is not None:
                    target = found
                else:
                    return {"ok": False,
                            "error": f"No Java found inside {path}",
                            "state": self.state()}
            if not target.is_file():
                return {"ok": False, "error": f"Java not found at {path}",
                        "state": self.state()}
            path = str(target)
        self.java_path = path
        config.JAVA_OVERRIDE = path
        self._save()
        return {"ok": True, "state": self.state()}

    def pick_java(self):
        """Native Windows file picker for the Java executable.

        pywebview dialogs must run on the GUI thread, while JS API calls run
        on worker threads, so the Windows common dialog is opened directly
        through ctypes instead of the bridge dialog API.
        """
        if os.name != "nt":
            return {"ok": False,
                    "error": "Type the path to the Java executable."}
        try:
            picked = pick_file(
                "Select javaw.exe",
                (("Java executables", "javaw.exe;java.exe"),
                 ("All files", "*.*")),
                default_ext="exe")
        except OSError as exc:
            return {"ok": False,
                    "error": f"Could not open the file picker: {exc}"}
        if not picked:
            return {"ok": False, "cancelled": True}
        return self.set_java(picked)

    def open_shared(self):
        try:
            MC.mkdir(parents=True, exist_ok=True)
        except OSError:
            return {"ok": False, "path": str(MC)}
        open_in_system(MC)
        return {"ok": True, "path": str(MC)}

    def poll(self):
        events = []
        while len(events) < 400:
            try:
                events.append(self._events.get_nowait())
            except queue.Empty:
                break
        while len(events) < 400:
            try:
                line = self._log_queue.get_nowait()
            except queue.Empty:
                break
            events.append({"t": "game", "line": line})
        return {"events": events, "busy": self.busy,
                "launching": bool(self._launching)}

    def save_ui_cache(self, cache_data):
        """Save UI cache (skin state, profile contents, etc.) to disk.

        The cache is written to a temporary file and swapped in, so a crash or
        a window closed mid-write can never leave a truncated JSON file behind.
        Oversized payloads are dropped instead of filling the disk.
        """
        from ..config import UI_CACHE_FILE, UI_CACHE_MAX_BYTES
        temp = UI_CACHE_FILE.with_suffix(".tmp")
        try:
            UI_CACHE_FILE.parent.mkdir(parents=True, exist_ok=True)
            payload = json.dumps(cache_data, ensure_ascii=False, indent=2)
            size = len(payload.encode("utf-8"))
            if size > UI_CACHE_MAX_BYTES:
                log.warning("UI cache is too large (%s bytes); skipping save",
                            size)
                if UI_CACHE_FILE.is_file():
                    UI_CACHE_FILE.unlink(missing_ok=True)
                return {"ok": False, "error": "Cache payload is too large."}
            with temp.open("w", encoding="utf-8") as handle:
                handle.write(payload)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(temp, UI_CACHE_FILE)
            return {"ok": True, "size": size}
        except (OSError, TypeError, ValueError) as exc:
            log.warning("Could not save UI cache: %s", exc)
            try:
                temp.unlink(missing_ok=True)
            except OSError:
                pass
            return {"ok": False, "error": str(exc)}

    def load_ui_cache(self):
        """Load UI cache from disk if it exists and is recent (< 1 hour old)."""
        from ..config import UI_CACHE_FILE, UI_CACHE_MAX_BYTES
        try:
            if not UI_CACHE_FILE.is_file():
                return {"ok": True, "cache": None}
            stat = UI_CACHE_FILE.stat()
            if stat.st_size > UI_CACHE_MAX_BYTES:
                log.warning("UI cache is oversized (%s bytes); discarding",
                            stat.st_size)
                UI_CACHE_FILE.unlink(missing_ok=True)
                return {"ok": True, "cache": None, "stale": True}
            age = time.time() - stat.st_mtime
            # Invalidate cache older than 1 hour (profiles/skins might have changed)
            if age > 3600:
                return {"ok": True, "cache": None, "stale": True}
            with UI_CACHE_FILE.open("r", encoding="utf-8") as handle:
                cache = json.load(handle)
            if not isinstance(cache, dict):
                raise ValueError("Cache root is not an object")
            return {"ok": True, "cache": cache, "age": int(age)}
        except (OSError, ValueError, json.JSONDecodeError) as exc:
            log.warning("Could not load UI cache: %s", exc)
            # A corrupt cache must never block startup: remove it.
            try:
                UI_CACHE_FILE.unlink(missing_ok=True)
            except OSError:
                pass
            return {"ok": False, "error": str(exc), "cache": None}
