"""Adapter between the Qt widgets and the launcher's existing Python API.

The native mode owns no state of its own: instances, the active build, memory,
accounts and folders all come from :class:`nexi.api.LauncherApi`, the same
object the page talks to through ``window.pywebview.api``. Calls are guarded so
a backend failure shows up as a status message instead of a traceback in the
window.
"""

from __future__ import annotations

import base64

from ..logging_setup import log


class Backend:
    """Everything the window needs from the launcher backend."""

    def __init__(self):
        from ..api import LauncherApi

        self._api = LauncherApi()
        self._icons: dict[str, bytes] = {}
        log.info("native: backend ready")

    @property
    def language(self) -> str:
        return str(getattr(self._api, "language", "en") or "en")

    # -- state ------------------------------------------------------------
    def state(self) -> dict:
        try:
            data = self._api.state()
            return data if isinstance(data, dict) else {}
        except Exception:
            log.exception("native: could not read the launcher state")
            return {}

    def poll(self) -> dict:
        """Drain queued backend events (log lines, progress, play/gameproc)."""
        try:
            data = self._api.poll()
            return data if isinstance(data, dict) else {}
        except Exception:
            log.exception("native: poll failed")
            return {}

    def select(self, slug: str) -> dict:
        try:
            result = self._api.select(str(slug or ""))
            data = result.get("state") if isinstance(result, dict) else None
            return data if isinstance(data, dict) else {}
        except Exception:
            log.exception("native: could not select the instance %r", slug)
            return {}

    # -- folders ----------------------------------------------------------
    def open_folder(self, kind: str) -> dict:
        """Open one of the selected instance's content folders in Explorer."""
        try:
            result = self._api.open_instance(str(kind or ""))
            return result if isinstance(result, dict) else {}
        except Exception as exc:  # noqa: BLE001 - reported in the status bar
            log.exception("native: could not open the folder %r", kind)
            return {"ok": False, "error": str(exc)}

    def open_item(self, kind: str, name: str) -> dict:
        """Open one file inside a content folder (a screenshot, a world)."""
        try:
            result = self._api.open_instance(str(kind or ""), str(name or ""))
            return result if isinstance(result, dict) else {}
        except Exception as exc:  # noqa: BLE001 - reported in the status bar
            log.exception("native: could not open %r in %r", name, kind)
            return {"ok": False, "error": str(exc)}

    def open(self, kind: str) -> None:
        """Open the game folder, the mods folder or the launcher log."""
        try:
            self._api.open(str(kind or "game"))
        except Exception:
            log.exception("native: could not open %r", kind)

    # -- launching --------------------------------------------------------
    def play(self, world: str = "", server: str = "") -> dict:
        try:
            result = self._api.play(world=str(world or ""),
                                    server=str(server or ""))
            return result if isinstance(result, dict) else {}
        except Exception as exc:  # noqa: BLE001 - shown in the status bar
            log.exception("native: play failed")
            return {"ok": False, "error": str(exc)}

    def stop(self) -> dict:
        try:
            result = self._api.game_stop()
            return result if isinstance(result, dict) else {}
        except Exception as exc:  # noqa: BLE001
            log.exception("native: stop failed")
            return {"ok": False, "error": str(exc)}

    def cancel(self) -> dict:
        try:
            result = self._api.cancel()
            return result if isinstance(result, dict) else {}
        except Exception:
            log.exception("native: cancel failed")
            return {"ok": False}

    # -- creating instances ----------------------------------------------
    def versions(self, force: bool = False) -> dict:
        try:
            return self._api.versions(force=bool(force)) or {}
        except Exception as exc:  # noqa: BLE001
            log.exception("native: could not load the version list")
            return {"versions": [], "installed": [], "error": str(exc)}

    def builds(self, loader_key: str, game_version: str) -> dict:
        try:
            return self._api.builds(loader_key, game_version) or {}
        except Exception as exc:  # noqa: BLE001
            log.exception("native: could not load loader builds")
            return {"builds": [], "error": str(exc), "note": ""}

    def create(self, name: str, version_id: str, loader_key=None,
               loader_version=None) -> dict:
        try:
            result = self._api.create(name, version_id, loader_key,
                                      loader_version)
            return result if isinstance(result, dict) else {}
        except Exception as exc:  # noqa: BLE001
            log.exception("native: create failed")
            return {"ok": False, "error": str(exc)}

    def pick_modpack(self) -> dict:
        try:
            result = self._api.pick_modpack() or {}
            return result if isinstance(result, dict) else {}
        except Exception as exc:  # noqa: BLE001 - shown in the status bar
            log.exception("native: could not pick a modpack")
            return {"ok": False, "error": str(exc)}

    def import_modpack(self, path: str) -> dict:
        try:
            result = self._api.import_modpack(str(path or ""))
            return result if isinstance(result, dict) else {}
        except Exception as exc:  # noqa: BLE001 - shown in the status bar
            log.exception("native: import failed")
            return {"ok": False, "error": str(exc)}

    # -- instance contents ------------------------------------------------
    def contents(self, slug: str | None = None) -> dict:
        try:
            result = self._api.profile_contents(slug)
            return result if isinstance(result, dict) else {}
        except Exception as exc:  # noqa: BLE001
            log.exception("native: could not read the profile contents")
            return {"ok": False, "error": str(exc)}

    def mods_toggle(self, filename: str, enabled: bool, slug: str) -> dict:
        try:
            result = self._api.mods_toggle(filename, bool(enabled), slug)
            return result if isinstance(result, dict) else {}
        except Exception as exc:  # noqa: BLE001
            log.exception("native: could not toggle %r", filename)
            return {"ok": False, "error": str(exc)}

    def mods_uninstall(self, project_id: str, filename: str,
                       slug: str) -> dict:
        try:
            result = self._api.mods_uninstall(project_id or filename,
                                              filename, slug)
            return result if isinstance(result, dict) else {}
        except Exception as exc:  # noqa: BLE001
            log.exception("native: could not uninstall %r", filename)
            return {"ok": False, "error": str(exc)}

    # -- per-instance settings -------------------------------------------
    def set_ram(self, value: int) -> dict:
        try:
            return self._api.set_ram(int(value)) or {}
        except Exception as exc:  # noqa: BLE001
            log.exception("native: could not save memory")
            return {"ok": False, "error": str(exc)}

    def set_account(self, account_id: str) -> dict:
        try:
            return self._api.instance_set_account(str(account_id or "")) or {}
        except Exception as exc:  # noqa: BLE001
            log.exception("native: could not save the profile account")
            return {"ok": False, "error": str(exc)}

    def set_java_args(self, text: str) -> dict:
        try:
            return self._api.instance_set_java_args(str(text or "")) or {}
        except Exception as exc:  # noqa: BLE001
            log.exception("native: could not save Java arguments")
            return {"ok": False, "error": str(exc)}

    # -- logs -------------------------------------------------------------
    def game_logs_open(self) -> dict:
        try:
            return self._api.game_logs_open() or {}
        except Exception as exc:  # noqa: BLE001
            return {"path": "", "text": "", "exists": False, "error": str(exc)}

    def game_logs_read(self) -> dict:
        try:
            return self._api.game_logs_read() or {}
        except Exception:
            return {"text": ""}

    def logs_open(self) -> dict:
        try:
            return self._api.logs_open() or {}
        except Exception as exc:  # noqa: BLE001
            return {"path": "", "text": "", "exists": False, "error": str(exc)}

    def logs_read(self) -> dict:
        try:
            return self._api.logs_read() or {}
        except Exception:
            return {"text": ""}

    def share_game_log(self) -> dict:
        try:
            return self._api.share_game_log("") or {}
        except Exception as exc:  # noqa: BLE001
            return {"ok": False, "error": str(exc)}

    def share_launcher_log(self) -> dict:
        try:
            return self._api.share_launcher_log() or {}
        except Exception as exc:  # noqa: BLE001
            return {"ok": False, "error": str(exc)}

    # -- icons ------------------------------------------------------------
    def icon(self, data_url: str) -> bytes:
        """Decoded bytes of a profile icon data URL (cached per URL)."""
        url = str(data_url or "")
        if not url.startswith("data:") or "," not in url:
            return b""
        cached = self._icons.get(url)
        if cached is not None:
            return cached
        try:
            payload = base64.b64decode(url.split(",", 1)[1], validate=False)
        except (ValueError, TypeError):
            payload = b""
        self._icons[url] = payload
        return payload

    def close(self) -> None:
        """Persist settings and unload plugins, exactly like closing the web UI."""
        try:
            self._api.on_close()
        except Exception:
            log.exception("native: close hook failed")
