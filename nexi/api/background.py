"""Home backgrounds: user-picked images/videos and optional preset art."""

import os
import shutil
import uuid
from pathlib import Path

from .. import media
from ..config import BACKGROUNDS_DIR
from ..logging_setup import log
from ..util import open_in_system, pick_file

BACKGROUND_DEFAULTS_DIR = BACKGROUNDS_DIR / "defaults"
BACKGROUND_HISTORY_LIMIT = 20
BACKGROUND_KINDS = {
    ".png": "image",
    ".jpg": "image",
    ".jpeg": "image",
    ".jfif": "image",
    ".webp": "image",
    ".bmp": "image",
    ".avif": "image",
    ".gif": "image",
    ".mp4": "video",
    ".webm": "video",
}


class BackgroundApi:
    @staticmethod
    def _background_path(folder, filename):
        """Resolve only a direct child with a supported background suffix."""
        name = Path(str(filename or "")).name
        suffix = Path(name).suffix.lower()
        if not name or suffix not in BACKGROUND_KINDS:
            return None
        path = folder / name
        try:
            return path if path.is_file() else None
        except OSError:
            return None

    @staticmethod
    def _background_record(path, name=None):
        return {
            "file": path.name,
            "name": str(name or path.name),
            "kind": BACKGROUND_KINDS[path.suffix.lower()],
            "url": media.url_for(path),
        }

    def _background_payload(self):
        """Return the active background, recent choices and available presets."""
        info = self._background if isinstance(self._background, dict) else {}
        active_path = self._background_path(BACKGROUNDS_DIR, info.get("file"))
        active = (self._background_record(
            active_path, info.get("name") or active_path.name)
            if active_path else None)

        recent = []
        seen = set()
        stored = self._background_history
        if not isinstance(stored, list):
            stored = []
        # Older launcher versions kept only one background setting. Keep that
        # file visible in the history without requiring a migration dialog.
        candidates = [info] + stored if active_path else stored
        for item in candidates:
            if not isinstance(item, dict):
                continue
            path = self._background_path(BACKGROUNDS_DIR, item.get("file"))
            if path is None or path.name in seen:
                continue
            seen.add(path.name)
            recent.append(self._background_record(
                path, item.get("name") or path.name))
            if len(recent) >= BACKGROUND_HISTORY_LIMIT:
                break

        presets = []
        try:
            BACKGROUND_DEFAULTS_DIR.mkdir(parents=True, exist_ok=True)
            for path in sorted(BACKGROUND_DEFAULTS_DIR.iterdir(),
                               key=lambda item: item.name.lower()):
                if (path.is_file()
                        and path.suffix.lower() in BACKGROUND_KINDS):
                    presets.append(self._background_record(path))
        except OSError:
            pass
        return {
            "active": bool(active),
            "kind": active["kind"] if active else "",
            "name": active["name"] if active else "",
            "file": active["file"] if active else "",
            "url": active["url"] if active else "",
            "history": recent,
            "defaults": presets,
        }

    def _activate_history_background(self, path, name):
        """Set a stored background and move it to the front of history."""
        record = {"file": path.name, "name": str(name or path.name),
                  "kind": BACKGROUND_KINDS[path.suffix.lower()]}
        with self._lock:
            self._background = record.copy()
            history = [record] + [
                item for item in self._background_history
                if isinstance(item, dict) and item.get("file") != path.name]
            self._background_history = history[:BACKGROUND_HISTORY_LIMIT]
            self._save()

    def _store_background_copy(self, source, display_name=None):
        """Copy a selected/preset file into the persistent user history."""
        BACKGROUNDS_DIR.mkdir(parents=True, exist_ok=True)
        suffix = source.suffix.lower()
        target = BACKGROUNDS_DIR / f"background-{uuid.uuid4().hex}{suffix}"
        shutil.copy2(source, target)
        record = {"file": target.name,
                  "name": str(display_name or source.name),
                  "kind": BACKGROUND_KINDS[suffix]}
        with self._lock:
            old_history = self._background_history
            if not isinstance(old_history, list):
                old_history = []
            self._background = record.copy()
            history = [record] + [
                item for item in old_history
                if isinstance(item, dict) and item.get("file") != target.name]
            self._background_history = history[:BACKGROUND_HISTORY_LIMIT]
            self._save()
        return record

    def background_pick(self):
        """Native picker for a picture, GIF, MP4 or WebM background."""
        if os.name != "nt":
            return {"ok": False,
                    "error": "The background picker needs Windows."}
        try:
            picked = pick_file(
                "Select a background",
                (("Pictures and videos",
                  "*.png;*.jpg;*.jpeg;*.jfif;*.webp;*.bmp;*.avif;"
                  "*.gif;*.mp4;*.webm"),
                 ("Pictures", "*.png;*.jpg;*.jpeg;*.jfif;*.webp;*.bmp;"
                              "*.avif;*.gif"),
                 ("Video", "*.mp4;*.webm"),
                 ("All files", "*.*")))
        except OSError as exc:
            return {"ok": False,
                    "error": f"Could not open the file picker: {exc}"}
        picked = picked.strip().strip('"')
        if not picked:
            return {"ok": False, "cancelled": True}
        source = Path(picked)
        suffix = source.suffix.lower()
        if suffix not in BACKGROUND_KINDS:
            return {"ok": False,
                    "error": "Pick a PNG, JPG, WEBP, GIF, MP4 or WebM file."}
        if not source.is_file():
            return {"ok": False,
                    "error": "The selected file was not found."}
        try:
            self._store_background_copy(source, source.name)
        except OSError as exc:
            return {"ok": False,
                    "error": f"Could not copy the background: {exc}"}
        log.info("Home background: %s", source.name)
        return {"ok": True, "state": self.state()}

    def background_use(self, filename, source="history"):
        """Activate a recent background or copy a preset into recent history."""
        filename = Path(str(filename or "")).name
        if str(source or "history") == "default":
            path = self._background_path(BACKGROUND_DEFAULTS_DIR, filename)
            if path is None:
                return {"ok": False, "error": "The default background was not found."}
            try:
                self._store_background_copy(path, path.name)
            except OSError as exc:
                return {"ok": False,
                        "error": f"Could not copy the background: {exc}"}
        else:
            path = self._background_path(BACKGROUNDS_DIR, filename)
            if path is None:
                return {"ok": False, "error": "The saved background was not found."}
            self._activate_history_background(path, filename)
        return {"ok": True, "state": self.state()}

    def background_remove(self, filename):
        """Remove one history item and its stored copy, if it is not a preset."""
        filename = Path(str(filename or "")).name
        with self._lock:
            known = any(isinstance(item, dict)
                        and item.get("file") == filename
                        for item in self._background_history)
            if not known and self._background.get("file") != filename:
                return {"ok": False,
                        "error": "The saved background was not found."}
            self._background_history = [
                item for item in self._background_history
                if not isinstance(item, dict) or item.get("file") != filename]
            if self._background.get("file") == filename:
                self._background = {}
            self._save()
        path = self._background_path(BACKGROUNDS_DIR, filename)
        if path:
            try:
                path.unlink()
            except OSError as exc:
                return {"ok": False,
                        "error": f"Could not remove the background: {exc}",
                        "state": self.state()}
        return {"ok": True, "state": self.state()}

    def background_open_defaults(self):
        """Open the folder where optional default wallpapers can be added."""
        try:
            BACKGROUND_DEFAULTS_DIR.mkdir(parents=True, exist_ok=True)
            open_in_system(BACKGROUND_DEFAULTS_DIR)
        except OSError as exc:
            return {"ok": False,
                    "error": f"Could not open the default backgrounds folder: {exc}"}
        return {"ok": True}

    def background_clear(self):
        """Go back to the animated panorama while preserving recent choices."""
        with self._lock:
            self._background = {}
            self._save()
        log.info("Home background cleared")
        return {"ok": True, "state": self.state()}
