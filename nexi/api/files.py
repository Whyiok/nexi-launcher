"""Read-only file browser and safe file operations for the active profile."""

import base64
import shutil
import time
import uuid
from pathlib import Path

from ..config import DATA_DIR
from ..logging_setup import log
from ..util import open_in_system


MAX_TEXT_BYTES = 1024 * 1024
MAX_ENTRIES = 800
MAX_UNDO = 30
TRASH_DIR = DATA_DIR / "trash"

TEXT_SUFFIXES = {
    ".bat", ".cfg", ".conf", ".css", ".csv", ".html", ".ini", ".json",
    ".json5", ".lang", ".log", ".md", ".mcmeta", ".properties", ".sh",
    ".toml", ".tsv", ".txt", ".xml", ".yaml", ".yml",
}

IMAGE_SUFFIXES = {
    ".bmp", ".gif", ".jpeg", ".jpg", ".png", ".webp",
}

INVALID_NAME_CHARS = set('\\/:*?"<>|')


def _file_kind(path: Path) -> str:
    suffix = path.suffix.lower()
    if suffix in IMAGE_SUFFIXES:
        return "image"
    if suffix in TEXT_SUFFIXES or not suffix:
        return "text"
    return "binary"


class FilesApi:
    """List, preview, edit, rename and delete files of the active profile."""

    # -- paths -------------------------------------------------------------

    def _files_root(self):
        instance = self.active_instance()
        if instance is None:
            return None
        return Path(instance["_root"]).resolve()

    @staticmethod
    def _files_target(root: Path, path):
        """Resolve a profile-relative path, refusing anything outside root."""
        rel = str(path or "").replace("\\", "/").strip().strip("/")
        parts = [part for part in rel.split("/") if part and part != "."]
        if any(part == ".." for part in parts):
            return None, ""
        target = (root / Path(*parts)).resolve() if parts else root
        try:
            target.relative_to(root)
        except ValueError:
            return None, ""
        return target, "/".join(parts)

    # -- undo --------------------------------------------------------------

    def _files_undo(self):
        stack = getattr(self, "_files_undo_stack", None)
        if stack is None:
            stack = []
            self._files_undo_stack = stack
        return stack

    def _files_push_undo(self, entry):
        stack = self._files_undo()
        stack.append(entry)
        del stack[:-MAX_UNDO]

    @staticmethod
    def _files_purge_trash(days=7):
        """Drop trashed items that are older than ``days`` (best effort)."""
        if not TRASH_DIR.is_dir():
            return
        cutoff = time.time() - days * 86400
        try:
            for item in TRASH_DIR.iterdir():
                try:
                    if item.stat().st_mtime >= cutoff:
                        continue
                    if item.is_dir():
                        shutil.rmtree(item, ignore_errors=True)
                    else:
                        item.unlink(missing_ok=True)
                except OSError:
                    continue
        except OSError:
            return

    def _files_undo_info(self):
        stack = self._files_undo()
        return {
            "count": len(stack),
            "label": str(stack[-1].get("label", "")) if stack else "",
        }

    # -- listing -----------------------------------------------------------

    def profile_files(self, path=""):
        """List one folder of the active profile (root when path is empty)."""
        root = self._files_root()
        if root is None:
            return {"ok": False, "error": "Select a profile first."}
        target, rel = self._files_target(root, path)
        if target is None:
            return {"ok": False, "error": "That path is not inside the profile."}
        if not target.exists():
            return {"ok": False, "error": "That folder no longer exists."}
        if target.is_file():
            return {"ok": False, "error": "That path is a file, not a folder."}
        try:
            children = sorted(
                target.iterdir(),
                key=lambda item: (not item.is_dir(), item.name.lower()))
        except OSError as exc:
            log.warning("profile_files: %s", exc)
            return {"ok": False, "error": f"Could not read the folder: {exc}"}

        entries = []
        for child in children[:MAX_ENTRIES]:
            is_dir = False
            size = 0
            try:
                is_dir = child.is_dir()
                if not is_dir:
                    size = child.stat().st_size
            except OSError:
                pass
            entries.append({
                "name": child.name,
                "path": child.relative_to(root).as_posix(),
                "dir": is_dir,
                "size": int(size),
                "kind": "folder" if is_dir else _file_kind(child),
            })
        return {"ok": True, "path": rel, "root": str(root),
                "entries": entries,
                "truncated": len(children) > MAX_ENTRIES,
                "undo": self._files_undo_info()}

    # -- reading -----------------------------------------------------------

    def profile_file_read(self, path=""):
        """Return a text file (JSON, logs, configs) as UTF-8 text."""
        root = self._files_root()
        if root is None:
            return {"ok": False, "error": "Select a profile first."}
        target, rel = self._files_target(root, path)
        if target is None or not rel:
            return {"ok": False, "error": "That path is not inside the profile."}
        if not target.is_file():
            return {"ok": False, "error": "That file no longer exists."}
        try:
            size = target.stat().st_size
        except OSError as exc:
            return {"ok": False, "error": str(exc)}
        if size > MAX_TEXT_BYTES:
            return {"ok": False, "size": size,
                    "error": "This file is too large to preview here. "
                             "Open it externally."}
        try:
            data = target.read_bytes()
        except OSError as exc:
            return {"ok": False, "error": str(exc)}
        if b"\x00" in data[:8192]:
            return {"ok": False, "size": size,
                    "error": "This is a binary file. Open it externally."}

        text = None
        for encoding in ("utf-8-sig", "cp1251"):
            try:
                text = data.decode(encoding)
                break
            except UnicodeDecodeError:
                continue
        if text is None:
            return {"ok": False, "size": size,
                    "error": "This file is not readable text. "
                             "Open it externally."}
        return {"ok": True, "path": rel, "name": target.name,
                "size": size, "kind": _file_kind(target), "text": text}

    # -- editing -----------------------------------------------------------

    def profile_file_write(self, path="", text=""):
        """Save an edited text file, keeping the previous version for undo."""
        root = self._files_root()
        if root is None:
            return {"ok": False, "error": "Select a profile first."}
        target, rel = self._files_target(root, path)
        if target is None or not rel:
            return {"ok": False, "error": "That path is not inside the profile."}
        if target.exists() and target.is_dir():
            return {"ok": False, "error": "That path is a folder."}
        if _file_kind(target) != "text":
            return {"ok": False,
                    "error": "Only text files can be edited here."}
        old_bytes = None
        encoding = "utf-8"
        if target.exists():
            try:
                old_bytes = target.read_bytes()
            except OSError as exc:
                return {"ok": False, "error": str(exc)}
            # Keep the original encoding so saving never introduces mojibake.
            if old_bytes.startswith(b"\xef\xbb\xbf"):
                encoding = "utf-8-sig"
            else:
                try:
                    old_bytes.decode("utf-8")
                except UnicodeDecodeError:
                    try:
                        old_bytes.decode("cp1251")
                        encoding = "cp1251"
                    except UnicodeDecodeError:
                        return {"ok": False,
                                "error": "This file is not readable text, so "
                                         "it cannot be edited safely."}
        try:
            data = str(text if text is not None else "").encode(encoding)
        except UnicodeEncodeError:
            # The original was cp1251 and the edit contains characters it
            # cannot represent; UTF-8 is the safe fallback.
            encoding = "utf-8"
            data = str(text if text is not None else "").encode(encoding)
        if len(data) > MAX_TEXT_BYTES:
            return {"ok": False,
                    "error": "The file is too large to save from here."}
        try:
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)
        except OSError as exc:
            return {"ok": False, "error": str(exc)}
        self._files_push_undo({
            "kind": "write",
            "path": rel,
            "bytes": (base64.b64encode(old_bytes).decode("ascii")
                      if old_bytes is not None else None),
            "label": f"edit {target.name}",
        })
        return {"ok": True, "path": rel, "size": len(data)}

    # -- rename / delete ---------------------------------------------------

    def profile_file_rename(self, path="", name=""):
        root = self._files_root()
        if root is None:
            return {"ok": False, "error": "Select a profile first."}
        target, rel = self._files_target(root, path)
        if target is None or not rel:
            return {"ok": False, "error": "That path is not inside the profile."}
        if not target.exists():
            return {"ok": False, "error": "That item no longer exists."}
        name = str(name or "").strip()
        if (not name or name in (".", "..") or len(name) > 200
                or any(char in INVALID_NAME_CHARS for char in name)):
            return {"ok": False, "error": "That name is not valid."}
        destination = target.parent / name
        if destination == target:
            return {"ok": True, "path": rel}
        if destination.exists():
            return {"ok": False,
                    "error": "An item with that name already exists."}
        try:
            target.rename(destination)
        except OSError as exc:
            return {"ok": False, "error": str(exc)}
        new_rel = destination.relative_to(root).as_posix()
        self._files_push_undo({
            "kind": "rename",
            "from": new_rel,
            "to": rel,
            "label": f"rename {name}",
        })
        return {"ok": True, "path": new_rel}

    def profile_file_delete(self, path=""):
        """Move a file or folder to the launcher trash (undoable)."""
        root = self._files_root()
        if root is None:
            return {"ok": False, "error": "Select a profile first."}
        target, rel = self._files_target(root, path)
        if target is None or not rel:
            return {"ok": False, "error": "That path is not inside the profile."}
        if not target.exists():
            return {"ok": False, "error": "That item no longer exists."}
        trash_dir = TRASH_DIR / uuid.uuid4().hex
        try:
            self._files_purge_trash()
            trash_dir.mkdir(parents=True, exist_ok=True)
            destination = trash_dir / target.name
            shutil.move(str(target), str(destination))
        except OSError as exc:
            return {"ok": False, "error": str(exc)}
        self._files_push_undo({
            "kind": "delete",
            "path": rel,
            "trash": str(destination),
            "label": f"delete {target.name}",
        })
        return {"ok": True, "path": rel}

    # -- create ------------------------------------------------------------

    def profile_file_mkdir(self, path="", name="New folder"):
        """Create a folder inside the given profile folder."""
        root = self._files_root()
        if root is None:
            return {"ok": False, "error": "Select a profile first."}
        parent, rel = self._files_target(root, path)
        if parent is None:
            return {"ok": False, "error": "That path is not inside the profile."}
        if not parent.is_dir():
            return {"ok": False, "error": "That folder no longer exists."}
        name = str(name or "").strip()
        if (not name or name in (".", "..") or len(name) > 200
                or any(char in INVALID_NAME_CHARS for char in name)):
            return {"ok": False, "error": "That name is not valid."}
        target = parent / name
        if target.exists():
            return {"ok": False, "error": "An item with that name already exists."}
        try:
            target.mkdir(parents=True, exist_ok=False)
        except OSError as exc:
            return {"ok": False, "error": str(exc)}
        new_rel = target.relative_to(root).as_posix()
        self._files_push_undo({
            "kind": "mkdir",
            "path": new_rel,
            "label": f"create {name}",
        })
        return {"ok": True, "path": new_rel}

    def profile_file_create(self, path="", name="new-file.txt"):
        """Create an empty text file inside the given profile folder."""
        root = self._files_root()
        if root is None:
            return {"ok": False, "error": "Select a profile first."}
        parent, rel = self._files_target(root, path)
        if parent is None:
            return {"ok": False, "error": "That path is not inside the profile."}
        if not parent.is_dir():
            return {"ok": False, "error": "That folder no longer exists."}
        name = str(name or "").strip()
        if (not name or name in (".", "..") or len(name) > 200
                or any(char in INVALID_NAME_CHARS for char in name)):
            return {"ok": False, "error": "That name is not valid."}
        target = parent / name
        if _file_kind(target) != "text":
            return {"ok": False,
                    "error": "Only text files can be created here."}
        if target.exists():
            return {"ok": False, "error": "An item with that name already exists."}
        try:
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(b"")
        except OSError as exc:
            return {"ok": False, "error": str(exc)}
        new_rel = target.relative_to(root).as_posix()
        self._files_push_undo({
            "kind": "write",
            "path": new_rel,
            "text": None,
            "label": f"create {name}",
        })
        return {"ok": True, "path": new_rel}

    # -- undo --------------------------------------------------------------

    def profile_file_undo(self):
        root = self._files_root()
        if root is None:
            return {"ok": False, "error": "Select a profile first."}
        stack = self._files_undo()
        if not stack:
            return {"ok": False, "error": "Nothing to undo."}
        entry = stack[-1]
        kind = entry.get("kind")
        try:
            if kind == "write":
                target, _ = self._files_target(root, entry.get("path"))
                if target is None:
                    return {"ok": False, "error": "That path is not valid."}
                old_bytes = entry.get("bytes")
                if old_bytes is None and entry.get("text") is not None:
                    old_bytes = base64.b64encode(
                        str(entry["text"]).encode("utf-8")).decode("ascii")
                if old_bytes is None:
                    if target.exists() and target.is_file():
                        target.unlink()
                else:
                    target.parent.mkdir(parents=True, exist_ok=True)
                    target.write_bytes(base64.b64decode(old_bytes))
            elif kind == "rename":
                current, _ = self._files_target(root, entry.get("from"))
                original, _ = self._files_target(root, entry.get("to"))
                if current is None or original is None or not current.exists():
                    return {"ok": False,
                            "error": "The renamed item no longer exists."}
                if original.exists():
                    return {"ok": False,
                            "error": "Cannot undo: the original name is taken."}
                current.rename(original)
            elif kind == "mkdir":
                target, _ = self._files_target(root, entry.get("path"))
                if target is None or not target.is_dir():
                    return {"ok": False,
                            "error": "The created folder no longer exists."}
                try:
                    target.rmdir()
                except OSError:
                    return {"ok": False,
                            "error": "The folder is not empty, so it was kept."}
            elif kind == "delete":
                target, _ = self._files_target(root, entry.get("path"))
                trashed = Path(entry.get("trash", ""))
                if target is None or not trashed.exists():
                    return {"ok": False,
                            "error": "The deleted item is no longer available."}
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.move(str(trashed), str(target))
            else:
                return {"ok": False, "error": "Unknown undo step."}
        except OSError as exc:
            return {"ok": False, "error": str(exc)}
        stack.pop()
        return {"ok": True,
                "message": f"Undone: {entry.get('label', 'change')}."}

    # -- system ------------------------------------------------------------

    def profile_file_open(self, path=""):
        """Open a profile file or folder in the system file manager."""
        root = self._files_root()
        if root is None:
            return {"ok": False, "error": "Select a profile first."}
        target, rel = self._files_target(root, path)
        if target is None:
            return {"ok": False, "error": "That path is not inside the profile."}
        if not target.exists():
            return {"ok": False, "error": "That item no longer exists."}
        try:
            open_in_system(target)
        except Exception as exc:  # pragma: no cover - OS dependent
            return {"ok": False, "error": str(exc)}
        return {"ok": True, "path": str(target)}
