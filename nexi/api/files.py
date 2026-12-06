"""File browser and safe file operations for the active profile."""

import base64
import binascii
import json
import os
import shutil
import time
import uuid
from pathlib import Path

from ..config import DATA_DIR
from ..logging_setup import log
from ..util import open_in_system


MAX_ENTRIES = 800
MAX_UNDO = 30
MAX_SEARCH_RESULTS = 60
MAX_SEARCH_FILE_BYTES = 512 * 1024
MAX_IMPORT_BYTES = 128 * 1024 * 1024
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

    def _files_redo(self):
        stack = getattr(self, "_files_redo_stack", None)
        if stack is None:
            stack = []
            self._files_redo_stack = stack
        return stack

    def _files_push_undo(self, entry):
        """Record a completed change.

        ``entry`` holds two steps: ``undo`` is applied by Undo, ``redo`` by
        Redo. A new change always drops the redo history, like a text editor.
        """
        stack = self._files_undo()
        stack.append(entry)
        del stack[:-MAX_UNDO]
        self._files_redo().clear()

    def _files_apply(self, root, step):
        """Apply one recorded step. Returns an error string, or None."""
        kind = step.get("kind")
        if kind == "write":
            target, _ = self._files_target(root, step.get("path"))
            if target is None:
                return "That path is not valid."
            data = step.get("bytes")
            if data is None:
                if target.exists() and target.is_file():
                    target.unlink()
            else:
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(data)
            return None
        if kind == "rename":
            source, _ = self._files_target(root, step.get("from"))
            destination, _ = self._files_target(root, step.get("to"))
            if source is None or destination is None:
                return "That path is not valid."
            if not source.exists():
                return "The renamed item no longer exists."
            if destination.exists():
                return "Cannot restore the name: it is already taken."
            source.rename(destination)
            return None
        if kind == "mkdir":
            target, _ = self._files_target(root, step.get("path"))
            if target is None:
                return "That path is not valid."
            if step.get("create"):
                target.mkdir(parents=True, exist_ok=False)
            else:
                if not target.is_dir():
                    return "The folder no longer exists."
                try:
                    target.rmdir()
                except OSError:
                    return "The folder is not empty, so it was kept."
            return None
        if kind == "delete":
            target, _ = self._files_target(root, step.get("path"))
            trash = Path(step.get("trash", ""))
            if target is None or not target.exists():
                return "The item no longer exists."
            trash.parent.mkdir(parents=True, exist_ok=True)
            shutil.move(str(target), str(trash))
            return None
        if kind == "restore":
            target, _ = self._files_target(root, step.get("path"))
            trash = Path(step.get("trash", ""))
            if target is None or not trash.exists():
                return "The deleted item is no longer available."
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.move(str(trash), str(target))
            return None
        return "Unknown history step."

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
        redo = self._files_redo()
        return {
            "count": len(stack),
            "label": str(stack[-1].get("label", "")) if stack else "",
            "redo_count": len(redo),
            "redo_label": str(redo[-1].get("label", "")) if redo else "",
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
        try:
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)
        except OSError as exc:
            return {"ok": False, "error": str(exc)}
        self._files_push_undo({
            "label": f"edit {target.name}",
            "undo": {"kind": "write", "path": rel, "bytes": old_bytes},
            "redo": {"kind": "write", "path": rel, "bytes": data},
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
            "label": f"rename {name}",
            "undo": {"kind": "rename", "from": new_rel, "to": rel},
            "redo": {"kind": "rename", "from": rel, "to": new_rel},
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
            destination = trash_dir / "item"
            shutil.move(str(target), str(destination))
            meta = {
                "path": rel,
                "name": target.name,
                "root": str(root),
                "deleted": time.time(),
                "is_dir": destination.is_dir(),
            }
            (trash_dir / "meta.json").write_text(
                json.dumps(meta), encoding="utf-8")
        except OSError as exc:
            return {"ok": False, "error": str(exc)}
        self._files_push_undo({
            "label": f"delete {target.name}",
            "undo": {"kind": "restore", "path": rel, "trash": str(destination)},
            "redo": {"kind": "delete", "path": rel, "trash": str(destination)},
        })
        return {"ok": True, "path": rel}

    # -- search ------------------------------------------------------------

    @staticmethod
    def _files_search_entry(root: Path, target: Path, is_dir: bool):
        try:
            rel = target.relative_to(root).as_posix()
            size = 0 if is_dir else target.stat().st_size
        except (OSError, ValueError):
            return None
        return {"path": rel, "name": target.name, "dir": is_dir,
                "kind": "folder" if is_dir else _file_kind(target),
                "size": size}

    def profile_files_search(self, query="", path=""):
        """Find files by name and by text content under one profile folder."""
        root = self._files_root()
        if root is None:
            return {"ok": False, "error": "Select a profile first."}
        needle = str(query or "").strip().lower()
        if len(needle) < 2:
            return {"ok": False,
                    "error": "Type at least two characters to search."}
        start, _ = self._files_target(root, path)
        if start is None:
            return {"ok": False, "error": "That path is not inside the profile."}
        if not start.is_dir():
            return {"ok": False, "error": "That folder no longer exists."}
        results = []
        truncated = False
        try:
            for current, dirs, files in os.walk(start):
                dirs[:] = sorted(name for name in dirs
                                 if not name.startswith("."))
                current_path = Path(current)
                for name in dirs:
                    if needle in name.lower():
                        entry = self._files_search_entry(
                            root, current_path / name, True)
                        if entry:
                            results.append(entry)
                    if len(results) >= MAX_SEARCH_RESULTS:
                        break
                if len(results) >= MAX_SEARCH_RESULTS:
                    truncated = True
                    break
                for name in files:
                    target = current_path / name
                    matched = needle in name.lower()
                    snippet = ""
                    try:
                        size = target.stat().st_size
                    except OSError:
                        size = MAX_SEARCH_FILE_BYTES + 1
                    if (not matched and target.suffix.lower() in TEXT_SUFFIXES
                            and size <= MAX_SEARCH_FILE_BYTES):
                        try:
                            content = target.read_text(encoding="utf-8",
                                                       errors="replace")
                        except OSError:
                            content = ""
                        index = content.lower().find(needle)
                        if index >= 0:
                            matched = True
                            line_start = content.rfind("\n", 0, index) + 1
                            line_end = content.find("\n", index)
                            if line_end < 0:
                                line_end = len(content)
                            snippet = content[line_start:line_end].strip()[:160]
                    if matched:
                        entry = self._files_search_entry(root, target, False)
                        if entry:
                            if snippet:
                                entry["snippet"] = snippet
                            results.append(entry)
                    if len(results) >= MAX_SEARCH_RESULTS:
                        truncated = True
                        break
                if len(results) >= MAX_SEARCH_RESULTS:
                    break
        except OSError as exc:
            return {"ok": False, "error": str(exc)}
        return {"ok": True, "items": results, "truncated": truncated,
                "query": str(query or "").strip()}

    # -- trash -------------------------------------------------------------

    @staticmethod
    def _trash_entry(folder: Path):
        """Return (item_path, meta) for one trash folder, or (None, None)."""
        meta = {}
        if not folder.is_dir():
            return None, meta
        meta_path = folder / "meta.json"
        if meta_path.is_file():
            try:
                data = json.loads(meta_path.read_text(encoding="utf-8"))
                if isinstance(data, dict):
                    meta = data
            except (OSError, json.JSONDecodeError):
                meta = {}
        item = folder / "item"
        if not item.exists():
            # Entries written by older builds kept the item directly in the
            # folder, next to no metadata.
            try:
                candidates = [entry for entry in folder.iterdir()
                              if entry.name != "meta.json"]
            except OSError:
                candidates = []
            item = candidates[0] if candidates else None
        return item, meta

    def profile_trash(self):
        """List deleted items that can still be restored."""
        root = self._files_root()
        if root is None:
            return {"ok": False, "error": "Select a profile first."}
        self._files_purge_trash()
        items = []
        try:
            folders = sorted(TRASH_DIR.iterdir(),
                             key=lambda path: path.stat().st_mtime,
                             reverse=True)
        except OSError:
            folders = []
        for folder in folders:
            if not folder.is_dir():
                continue
            item, meta = self._trash_entry(folder)
            if item is None:
                continue
            deleted = meta.get("deleted")
            if not isinstance(deleted, (int, float)):
                try:
                    deleted = folder.stat().st_mtime
                except OSError:
                    deleted = 0
            items.append({
                "id": folder.name,
                "name": str(meta.get("name") or item.name),
                "path": str(meta.get("path") or item.name),
                "is_dir": bool(item.is_dir()),
                "deleted": float(deleted),
                "restorable": str(meta.get("root", "")) in ("", str(root)),
            })
        return {"ok": True, "items": items}

    def profile_trash_restore(self, trash_id=""):
        """Move one trashed item back to its original profile path."""
        root = self._files_root()
        if root is None:
            return {"ok": False, "error": "Select a profile first."}
        trash_id = str(trash_id or "")
        if not trash_id or any(char not in "0123456789abcdef"
                               for char in trash_id.lower()):
            return {"ok": False, "error": "That trash item is not valid."}
        folder = TRASH_DIR / trash_id
        if not folder.is_dir():
            return {"ok": False, "error": "That item is no longer in the trash."}
        item, meta = self._trash_entry(folder)
        if item is None:
            return {"ok": False, "error": "That item is no longer in the trash."}
        rel = str(meta.get("path") or item.name)
        target, rel = self._files_target(root, rel)
        if target is None:
            return {"ok": False, "error": "That path is not inside the profile."}
        try:
            if target.exists():
                stem, suffix = target.stem, target.suffix
                for index in range(2, 100):
                    candidate = target.with_name(
                        f"{stem} (restored {index}){suffix}")
                    if not candidate.exists():
                        target = candidate
                        break
                else:
                    return {"ok": False,
                            "error": ("Too many copies of that file already "
                                      "exist.")}
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.move(str(item), str(target))
            shutil.rmtree(folder, ignore_errors=True)
        except OSError as exc:
            return {"ok": False, "error": str(exc)}
        restored = target.relative_to(root).as_posix()
        return {"ok": True, "path": restored}

    def profile_trash_empty(self):
        """Delete everything in the launcher trash for good."""
        try:
            if TRASH_DIR.is_dir():
                for entry in TRASH_DIR.iterdir():
                    if entry.is_dir():
                        shutil.rmtree(entry, ignore_errors=True)
                    else:
                        entry.unlink(missing_ok=True)
        except OSError as exc:
            return {"ok": False, "error": str(exc)}
        return {"ok": True}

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
            "label": f"create {name}",
            "undo": {"kind": "mkdir", "path": new_rel, "create": False},
            "redo": {"kind": "mkdir", "path": new_rel, "create": True},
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
            "label": f"create {name}",
            "undo": {"kind": "write", "path": new_rel, "bytes": None},
            "redo": {"kind": "write", "path": new_rel, "bytes": b""},
        })
        return {"ok": True, "path": new_rel}

    def profile_file_import(self, path="", name="", data=""):
        """Copy a file chosen in the launcher into the profile folder.

        The page can only read the bytes of a picked file, never its path, so
        the browser sends base64 and the launcher writes it next to the
        current folder. Existing names are never overwritten: a `` (2)``
        suffix is added instead.
        """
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
        try:
            raw = base64.b64decode(str(data or ""), validate=True)
        except (binascii.Error, ValueError):
            return {"ok": False, "error": "That file could not be read."}
        if not raw:
            return {"ok": False, "error": "That file is empty."}
        if len(raw) > MAX_IMPORT_BYTES:
            return {"ok": False,
                    "error": (f"That file is larger than "
                              f"{MAX_IMPORT_BYTES // (1024 ** 2)} MB.")}
        base = parent / name
        target = base
        index = 2
        while target.exists():
            if index > 999:
                return {"ok": False,
                        "error": "Too many files with that name already."}
            target = base.with_name(f"{base.stem} ({index}){base.suffix}")
            index += 1
        part = target.with_name(target.name + ".part")
        try:
            target.parent.mkdir(parents=True, exist_ok=True)
            part.write_bytes(raw)
            os.replace(part, target)
        except OSError as exc:
            try:
                part.unlink(missing_ok=True)
            except OSError:
                pass
            return {"ok": False, "error": f"Could not write the file: {exc}"}
        new_rel = target.relative_to(root).as_posix()
        self._files_push_undo({
            "label": f"add {target.name}",
            "undo": {"kind": "write", "path": new_rel, "bytes": None},
            "redo": {"kind": "write", "path": new_rel, "bytes": raw},
        })
        return {"ok": True, "path": new_rel, "name": target.name,
                "size": len(raw)}

    # -- undo --------------------------------------------------------------

    def profile_file_undo(self):
        root = self._files_root()
        if root is None:
            return {"ok": False, "error": "Select a profile first."}
        stack = self._files_undo()
        if not stack:
            return {"ok": False, "error": "Nothing to undo."}
        entry = stack[-1]
        try:
            error = self._files_apply(root, entry.get("undo") or {})
        except OSError as exc:
            return {"ok": False, "error": str(exc)}
        if error:
            return {"ok": False, "error": error}
        stack.pop()
        redo = self._files_redo()
        redo.append(entry)
        del redo[:-MAX_UNDO]
        return {"ok": True,
                "message": f"Undone: {entry.get('label', 'change')}.",
                "undo": self._files_undo_info()}

    def profile_file_redo(self):
        root = self._files_root()
        if root is None:
            return {"ok": False, "error": "Select a profile first."}
        stack = self._files_redo()
        if not stack:
            return {"ok": False, "error": "Nothing to redo."}
        entry = stack[-1]
        try:
            error = self._files_apply(root, entry.get("redo") or {})
        except OSError as exc:
            return {"ok": False, "error": str(exc)}
        if error:
            return {"ok": False, "error": error}
        stack.pop()
        undo = self._files_undo()
        undo.append(entry)
        del undo[:-MAX_UNDO]
        return {"ok": True,
                "message": f"Redone: {entry.get('label', 'change')}.",
                "undo": self._files_undo_info()}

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
