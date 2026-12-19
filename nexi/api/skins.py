"""Skin preview, upload and variant switching."""

import base64
import hashlib
import json
import os
import re
import threading
import time
import urllib.parse
from pathlib import Path

from ..config import SKINS_DIR
from ..logging_setup import log
from ..ms_auth import (
    MC_SKIN_URL, minecraft_capes, minecraft_set_cape,
)
from ..net import http_get, _host_is_private
from ..skin_images import (
    _default_skin_png, _skin_dimensions, _upload_skin,
)
from ..util import pick_file

SKIN_HISTORY_LIMIT = 24
SITE_SKIN_MAX_BYTES = 1024 * 1024
HISTORY_DIR = SKINS_DIR / "history"
_HISTORY_HASH = re.compile(r"^[0-9a-f]{16}$")

# Lock for skin history operations to prevent race conditions
_history_lock = threading.Lock()

# Cape textures are a few small PNGs served by Mojang; keep them in memory so
# opening the cape row repeatedly does not download the same file again.
_CAPE_TEXTURE_CACHE = {}
_CAPE_TEXTURE_LOCK = threading.Lock()
CAPE_TEXTURE_MAX_BYTES = 512 * 1024
CAPE_TEXTURE_HOST = "textures.minecraft.net"


class SkinsApi:
    def _skin_path(self, account):
        return SKINS_DIR / f"{account['id']}.png"

    def _skin_account(self, account_id=""):
        """The account whose skin is being managed, falling back to the active
        one. The skin page can target any account, not only the active one."""
        return self._account_by_id(account_id) or self._active_account()

    def _skin_payload(self, account_id=""):
        account = self._skin_account(account_id)
        if account is None:
            return {"ok": False,
                    "error": "Add an account in Settings first."}
        path = self._skin_path(account)
        data = None
        if path.is_file():
            try:
                data = path.read_bytes()
            except OSError:
                data = None
        default = data is None
        variant = account.get("skin_variant", "classic")
        variant = "slim" if variant == "slim" else "classic"
        if data is None:
            data = _default_skin_png()
        skin = "data:image/png;base64," + base64.b64encode(data).decode("ascii")
        return {
            "ok": True,
            "id": account["id"],
            "name": account["name"],
            "type": account["type"],
            "uuid": account.get("uuid", ""),
            # Nexi accounts only point at a Minecraft identity on the site;
            # their skins are managed through the linked Microsoft account.
            "online": account["type"] == "microsoft"
                      and bool(account.get("uuid", "")),
            "variant": variant,
            "skin": skin,
            "default": default,
            "path": "" if default else str(path),
        }

    def skin_state(self, account_id=""):
        return self._skin_payload(account_id)

    # ------------------------------------------------------- skin history
    #
    # Every skin the launcher saves is also copied into
    # ``%APPDATA%\nexi-launcher\skins\history`` with a small JSON index, so a
    # previous skin can be restored with one click. The files are plain PNGs
    # of the account's own skins; nothing here ever leaves the computer.

    def _history_index_path(self):
        return HISTORY_DIR / "index.json"

    def _history_index(self):
        try:
            parsed = json.loads(
                self._history_index_path().read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return []
        items = parsed.get("items") if isinstance(parsed, dict) else None
        if not isinstance(items, list):
            return []
        clean = []
        for item in items:
            if not isinstance(item, dict):
                continue
            digest = str(item.get("hash") or "")
            if not _HISTORY_HASH.match(digest):
                continue
            clean.append({
                "hash": digest,
                "variant": "slim" if item.get("variant") == "slim"
                           else "classic",
                "source": str(item.get("source") or ""),
                "added": int(item.get("added") or 0),
            })
        return clean

    def _history_write(self, items):
        try:
            HISTORY_DIR.mkdir(parents=True, exist_ok=True)
            self._history_index_path().write_text(
                json.dumps({"version": 1, "items": items},
                           ensure_ascii=False, indent=2),
                encoding="utf-8")
        except OSError as exc:
            log.warning("Could not write the skin history index: %s", exc)

    def _history_add(self, data, variant, source):
        """Keep ``data`` in the history; returns its id or an empty string.

        Thread-safe: uses lock to prevent race conditions during concurrent adds.
        """
        digest = hashlib.sha256(data).hexdigest()[:16]
        with _history_lock:
            items = [item for item in self._history_index()
                     if item["hash"] != digest]
            try:
                HISTORY_DIR.mkdir(parents=True, exist_ok=True)
                (HISTORY_DIR / f"{digest}.png").write_bytes(data)
            except OSError as exc:
                log.warning("Could not keep the skin in history: %s", exc)
                return ""
            items.insert(0, {
                "hash": digest,
                "variant": "slim" if variant == "slim" else "classic",
                "source": str(source or ""),
                "added": int(time.time()),
            })
            for extra in items[SKIN_HISTORY_LIMIT:]:
                try:
                    (HISTORY_DIR / f"{extra['hash']}.png").unlink()
                except OSError:
                    pass
            del items[SKIN_HISTORY_LIMIT:]
            self._history_write(items)
            return digest

    def _history_seed(self):
        """One-time import of skins picked before the history existed."""
        if self._history_index_path().exists():
            return
        for account in getattr(self, "_accounts", None) or []:
            path = self._skin_path(account)
            try:
                data = path.read_bytes()
            except OSError:
                continue
            self._history_add(data, account.get("skin_variant", "classic"),
                              account.get("name", ""))
        # An empty index marks the seed as done even when there was nothing
        # to import.
        self._history_write(self._history_index())

    def skin_history(self, account_id=""):
        """Items for the skin history row, newest first."""
        account = self._skin_account(account_id)
        if account is None:
            return {"ok": False, "items": [],
                    "error": "Add an account in Settings first."}
        self._history_seed()
        current_hash = ""
        path = self._skin_path(account)
        try:
            if path.is_file():
                current_hash = hashlib.sha256(path.read_bytes()).hexdigest()[:16]
        except OSError:
            current_hash = ""
        items = []
        missing = False
        for entry in self._history_index():
            try:
                data = (HISTORY_DIR / f"{entry['hash']}.png").read_bytes()
            except OSError:
                missing = True
                continue
            items.append({
                "hash": entry["hash"],
                "variant": entry["variant"],
                "source": entry["source"],
                "added": entry["added"],
                "active": entry["hash"] == current_hash,
                "skin": "data:image/png;base64,"
                        + base64.b64encode(data).decode("ascii"),
            })
        if missing:
            self._history_write([{
                "hash": item["hash"],
                "variant": item["variant"],
                "source": item["source"],
                "added": item["added"],
            } for item in items])
        return {"ok": True, "items": items, "limit": SKIN_HISTORY_LIMIT}

    def skin_history_use(self, digest="", account_id=""):
        """Make a history entry the chosen skin of the account again."""
        account = self._skin_account(account_id)
        if account is None:
            return {"ok": False,
                    "error": "Add an account in Settings first."}
        if account["type"] != "microsoft":
            return {"ok": False,
                    "error": "Skins can only be applied to a Microsoft "
                             "account."}
        digest = str(digest or "").strip().lower()
        if not _HISTORY_HASH.match(digest):
            return {"ok": False, "error": "That skin is not in the history."}
        path = HISTORY_DIR / f"{digest}.png"
        try:
            data = path.read_bytes()
        except OSError:
            return {"ok": False,
                    "error": "That skin is no longer in the history."}
        if _skin_dimensions(data) not in ((64, 64), (64, 32)):
            return {"ok": False,
                    "error": "The saved skin file is not a Minecraft skin."}
        try:
            SKINS_DIR.mkdir(parents=True, exist_ok=True)
            self._skin_path(account).write_bytes(data)
        except OSError as exc:
            return {"ok": False, "error": f"Could not save the skin: {exc}"}
        entry = next((item for item in self._history_index()
                      if item["hash"] == digest), None)
        if entry is not None:
            with self._lock:
                account["skin_variant"] = entry["variant"]
                self._save()
        log.info("Skin restored from history for account %s", account["name"])
        return self._skin_payload(account["id"])

    def skin_history_clear(self, account_id=""):
        """Delete every history entry; the account's current skin is kept."""
        try:
            for path in HISTORY_DIR.glob("*.png"):
                path.unlink()
        except OSError as exc:
            return {"ok": False,
                    "error": f"Could not clear the skin history: {exc}"}
        self._history_write([])
        log.info("Skin history cleared")
        return {"ok": True, "items": []}

    def skin_pick(self, account_id=""):
        """Pick a PNG skin file and keep a copy for the chosen account."""
        account = self._skin_account(account_id)
        if account is None:
            return {"ok": False,
                    "error": "Add an account in Settings first."}
        if account["type"] != "microsoft":
            return {"ok": False,
                    "error": "Sign in with a Microsoft account to change "
                             "the skin."}
        if os.name != "nt":
            return {"ok": False, "error": "The image picker needs Windows."}
        try:
            picked = pick_file(
                "Select a Minecraft skin",
                (("Minecraft skin", "*.png"), ("All files", "*.*")),
                default_ext="png")
        except OSError as exc:
            return {"ok": False,
                    "error": f"Could not open the file picker: {exc}"}
        if not picked:
            return {"ok": False, "cancelled": True}
        try:
            data = Path(picked).read_bytes()
        except OSError as exc:
            return {"ok": False, "error": f"Could not read the image: {exc}"}
        if _skin_dimensions(data) not in ((64, 64), (64, 32)):
            return {"ok": False,
                    "error": "A Minecraft skin must be a 64×64 or "
                             "64×32 PNG."}
        try:
            SKINS_DIR.mkdir(parents=True, exist_ok=True)
            self._skin_path(account).write_bytes(data)
        except OSError as exc:
            return {"ok": False, "error": f"Could not save the skin: {exc}"}
        self._history_add(data, account.get("skin_variant", "classic"),
                          account.get("name", ""))
        log.info("Skin selected for account %s", account["name"])
        return self._skin_payload(account["id"])

    def skin_set_image(self, data_url="", account_id="", variant=""):
        """Save a skin supplied by the UI (the built-in standard skins).

        Unlike ``skin_pick`` this does not open a file dialog: the page sends
        a data: URL for an image it generated locally.
        """
        account = self._skin_account(account_id)
        if account is None:
            return {"ok": False,
                    "error": "Add an account in Settings first."}
        if account["type"] != "microsoft":
            return {"ok": False,
                    "error": "Sign in with a Microsoft account to change "
                             "the skin."}
        match = re.match(r"^data:image/png;base64,(.+)$",
                         str(data_url or ""), re.DOTALL)
        if not match:
            return {"ok": False, "error": "That skin is not a PNG image."}
        try:
            data = base64.b64decode(match.group(1), validate=True)
        except (ValueError, TypeError):
            return {"ok": False, "error": "That skin is not a PNG image."}
        if _skin_dimensions(data) not in ((64, 64), (64, 32)):
            return {"ok": False,
                    "error": "A Minecraft skin must be a 64×64 or 64×32 PNG."}
        try:
            SKINS_DIR.mkdir(parents=True, exist_ok=True)
            self._skin_path(account).write_bytes(data)
        except OSError as exc:
            return {"ok": False, "error": f"Could not save the skin: {exc}"}
        model = "slim" if str(variant).lower() == "slim" else (
            account.get("skin_variant", "classic"))
        with self._lock:
            account["skin_variant"] = model
            self._save()
        self._history_add(data, model, "Standard")
        log.info("Standard skin chosen for account %s", account["name"])
        return self._skin_payload(account["id"])

    def skin_variant(self, variant="classic", account_id=""):
        variant = "slim" if str(variant).lower() == "slim" else "classic"
        with self._lock:
            account = self._skin_account(account_id)
            if account is None:
                return {"ok": False,
                        "error": "Add an account in Settings first."}
            account["skin_variant"] = variant
            self._save()
        return self._skin_payload(account["id"])

    def skin_apply(self, account_id=""):
        """Apply the chosen skin to the chosen (or active) account."""
        account = self._skin_account(account_id)
        if account is None:
            return {"ok": False,
                    "error": "Add an account in Settings first."}
        path = self._skin_path(account)
        try:
            data = path.read_bytes() if path.is_file() else _default_skin_png()
        except OSError as exc:
            return {"ok": False, "error": f"Could not read the skin file: {exc}"}
        variant = account.get("skin_variant", "classic")
        variant = "slim" if variant == "slim" else "classic"
        if account["type"] != "microsoft":
            return {"ok": False,
                    "error": "Sign in with a Microsoft account to change "
                             "the in-game skin."}
        try:
            token = self._ms_refresh(account)
            if not token:
                return {"ok": False,
                        "error": self._refresh_failed_message(account,
                                                              "Microsoft")}
            _upload_skin(MC_SKIN_URL, token,
                         [("variant", variant)], data)
        except Exception as exc:
            log.warning("Skin upload failed: %s", exc)
            return {"ok": False, "error": f"Skin upload failed: {exc}"}
        log.info("Skin applied for account %s", account["name"])
        return {"ok": True,
                "message": f"Skin applied to {account['name']}."}

    # ------------------------------------------------------------- capes
    #
    # Minecraft does not accept cape uploads from players: an account can only
    # enable one of the capes it already owns (or hide the active one). The
    # launcher therefore reads the profile's ``capes`` list and switches the
    # active cape through the same Minecraft services API the game uses.

    def _cached_cape_texture(self, url):
        """The cached data URL for a cape, or "" without touching the network."""
        url = str(url or "").strip()
        if url.startswith("http://"):
            url = "https://" + url[len("http://"):]
        with _CAPE_TEXTURE_LOCK:
            return _CAPE_TEXTURE_CACHE.get(url, "")

    def _cape_texture(self, url):
        """A cape texture as a data URL, cached by its Mojang URL."""
        url = str(url or "").strip()
        # Old profiles can still hand out http:// texture URLs.
        if url.startswith("http://"):
            url = "https://" + url[len("http://"):]
        with _CAPE_TEXTURE_LOCK:
            cached = _CAPE_TEXTURE_CACHE.get(url)
        if cached is not None:
            return cached
        parsed = urllib.parse.urlparse(url)
        host = (parsed.hostname or "").strip(".").lower()
        if (parsed.scheme != "https" or host != CAPE_TEXTURE_HOST
                or parsed.username or parsed.password):
            return ""
        try:
            data = http_get(url, timeout=20)
        except Exception as exc:
            log.warning("Could not download a cape texture: %s", exc)
            return ""
        if (len(data) > CAPE_TEXTURE_MAX_BYTES
                or _skin_dimensions(data) is None):
            return ""
        encoded = "data:image/png;base64," + base64.b64encode(data).decode(
            "ascii")
        with _CAPE_TEXTURE_LOCK:
            _CAPE_TEXTURE_CACHE[url] = encoded
        return encoded

    def skin_capes(self, account_id=""):
        """The capes the account owns, with the active one marked."""
        account = self._skin_account(account_id)
        if account is None:
            return {"ok": True, "items": [], "online": False, "active": ""}
        if (account["type"] != "microsoft"
                or not account.get("uuid", "")):
            return {"ok": True, "items": [], "online": False, "active": ""}
        try:
            token = self._ms_refresh(account)
        except Exception as exc:
            log.warning("Cape list refresh failed: %s", exc)
            return {"ok": False, "items": [], "online": True,
                    "error": f"Could not refresh the Microsoft sign-in: {exc}"}
        if not token:
            return {"ok": False, "items": [], "online": True,
                    "error": self._refresh_failed_message(account,
                                                          "Microsoft")}
        try:
            capes = minecraft_capes(token)
        except Exception as exc:
            log.warning("Could not read the cape list: %s", exc)
            return {"ok": False, "items": [], "online": True,
                    "error": f"Could not load the capes: {exc}"}
        items = []
        active = ""
        for cape in capes:
            is_active = cape.get("state", "").upper() == "ACTIVE"
            if is_active:
                active = cape["id"]
            url = cape.get("url", "")
            items.append({
                "id": cape["id"],
                "alias": cape.get("alias", ""),
                "active": is_active,
                "url": url,
                # Only hand out already-downloaded swatches here: fetching
                # every texture inside this call could take 20 s on a slow
                # connection. The page asks for them one by one instead.
                "texture": self._cached_cape_texture(url),
            })
        return {"ok": True, "items": items, "online": True, "active": active}

    def skin_cape_texture(self, url="", account_id=""):
        """Download one cape texture on demand for the editor swatch."""
        account = self._skin_account(account_id)
        if account is None or account["type"] != "microsoft":
            return {"ok": False,
                    "error": "Sign in with a Microsoft account to see the "
                             "capes."}
        texture = self._cape_texture(url)
        if not texture:
            return {"ok": False, "error": "Could not load that cape texture."}
        return {"ok": True, "texture": texture}

    def skin_cape_set(self, cape_id="", account_id=""):
        """Enable one of the account's capes, or hide it with an empty id."""
        account = self._skin_account(account_id)
        if account is None:
            return {"ok": False,
                    "error": "Add an account in Settings first."}
        if account["type"] != "microsoft":
            return {"ok": False,
                    "error": "Sign in with a Microsoft account to change "
                             "the cape."}
        cape_id = str(cape_id or "").strip()
        try:
            token = self._ms_refresh(account)
        except Exception as exc:
            log.warning("Cape change refresh failed: %s", exc)
            return {"ok": False,
                    "error": f"Could not refresh the Microsoft sign-in: {exc}"}
        if not token:
            return {"ok": False,
                    "error": self._refresh_failed_message(account,
                                                          "Microsoft")}
        try:
            owned = minecraft_capes(token)
            if cape_id and not any(item["id"] == cape_id for item in owned):
                return {"ok": False,
                        "error": "This account does not own that cape."}
            minecraft_set_cape(token, cape_id)
        except Exception as exc:
            log.warning("Cape change failed: %s", exc)
            return {"ok": False, "error": f"Could not change the cape: {exc}"}
        log.info("Cape %s for account %s",
                 cape_id or "hidden", account["name"])
        return {"ok": True,
                "message": "Cape hidden." if not cape_id else "Cape updated."}

    # ------------------------------------------------- skins handed by the site
    #
    # The Nexi site editor can open ``nexi://skin?url=...``: the launcher
    # downloads that PNG, stores it as the account's chosen skin and opens the
    # skin page. Applying it stays an explicit click, so nothing is uploaded
    # without the user asking.

    def _skin_source_allowed(self, parsed):
        """Whether a ``nexi://skin`` download may come from *parsed*'s host.

        SECURITY: Only accepts the configured Nexi site URL, not arbitrary
        local/private hosts (防止 SSRF к локальным роутерам/сервисам).
        """
        host = (parsed.hostname or "").strip().rstrip(".").lower()
        if not host:
            return False

        # Only allow the explicitly configured Nexi site URL
        base = str(getattr(self, "nexi_base_url", "") or "").strip()
        try:
            site = urllib.parse.urlparse(base)
        except ValueError:
            return False
        site_host = (site.hostname or "").strip().rstrip(".").lower()

        # Accept only exact match with configured site, or localhost variants
        # when site is explicitly set to localhost
        if site_host and host == site_host:
            return True

        # Allow localhost/127.0.0.1 only if site is also localhost
        if host in ("localhost", "127.0.0.1", "::1") and \
           site_host in ("localhost", "127.0.0.1", "::1"):
            return True

        return False

    def skin_from_site(self, url="", variant="", name="", account_id=""):
        """Save a skin handed over by the Nexi site."""
        account = self._skin_account(account_id)
        if account is None or account.get("type") != "microsoft":
            # The site does not know launcher account ids, so a handover goes
            # to the first signed-in Microsoft account instead of whatever
            # account happens to be active.
            with self._lock:
                account = next((item for item in self._accounts
                                if item.get("type") == "microsoft"
                                and (item.get("refresh_token")
                                     or item.get("access_token"))), None)
        if account is None:
            return {"ok": False,
                    "error": "Sign in with a Microsoft account first — skins "
                             "from the site are applied to it."}
        url = str(url or "").strip()
        try:
            parsed = urllib.parse.urlparse(url)
        except ValueError:
            parsed = None
        if (parsed is None or parsed.scheme not in ("http", "https")
                or not parsed.netloc or parsed.username or parsed.password):
            return {"ok": False,
                    "error": "The skin link from the site is broken."}
        if not self._skin_source_allowed(parsed):
            # The nexi:// handler can be triggered by any web page, so only the
            # configured site (or a local/LAN address, which is how a
            # self-hosted site is usually opened) may hand over a skin.
            log.warning("Rejected a skin handover from %s", parsed.hostname)
            return {"ok": False,
                    "error": "The skin link does not come from your Nexi site."}
        try:
            data = http_get(url, timeout=20)
        except Exception as exc:
            log.warning("Skin download from the site failed: %s", exc)
            return {"ok": False,
                    "error": f"Could not download the skin: {exc}"}
        if len(data) > SITE_SKIN_MAX_BYTES:
            return {"ok": False, "error": "The skin file is too large."}
        if _skin_dimensions(data) not in ((64, 64), (64, 32)):
            return {"ok": False,
                    "error": "The site sent an invalid skin file."}
        try:
            SKINS_DIR.mkdir(parents=True, exist_ok=True)
            self._skin_path(account).write_bytes(data)
        except OSError as exc:
            return {"ok": False, "error": f"Could not save the skin: {exc}"}
        chosen = "slim" if str(variant).lower() == "slim" else "classic"
        with self._lock:
            account["skin_variant"] = chosen
            self._save()
        label = str(name or "").strip()[:40] or account.get("name", "")
        self._history_add(data, chosen, label)
        log.info("Skin from the site saved for account %s", account["name"])
        self._event(
            "nexi_skin", ok=True, account=account["id"], name=label,
            variant=chosen,
            message="Skin loaded from the site. Press \"Apply to account\" "
                    "to use it in game.")
        return {"ok": True, "account": account["id"]}
