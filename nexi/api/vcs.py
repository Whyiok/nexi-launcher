"""Build version control bridged to the page (save, restore, compare, sync)."""

from pathlib import Path

from .. import snapshots
from ..logging_setup import log
from ..util import pick_folder


class VcsApi:
    def _vcs_instance(self, slug=""):
        slug = str(slug or "")
        if slug:
            for instance in self.instances:
                if instance["_slug"] == slug:
                    return instance
        return self.active_instance()

    def _vcs_running(self, slug) -> bool:
        try:
            return str(slug) in self._running_slugs()
        except Exception:  # noqa: BLE001 - running state is advisory here
            return False

    def _vcs_payload(self, slug="", include_status=True):
        instance = self._vcs_instance(slug)
        if instance is None:
            return {"ok": False, "error": "Select a profile first.",
                    "snapshots": [], "changes": {"total": 0, "counts": {},
                    "files": [], "truncated": False}, "head": ""}
        root = Path(instance["_root"])
        payload = snapshots.state(root, include_status=include_status)
        folder = str(getattr(self, "vcs_folder", "") or "")
        payload.update({
            "ok": True,
            "slug": instance["_slug"],
            "folder": folder,
            "folder_ok": bool(folder and Path(folder).is_dir()),
        })
        return payload

    def vcs_state(self, slug=""):
        return self._vcs_payload(slug)

    def vcs_diff(self, base_id, target_id):
        """What changed between two saved versions (base -> target)."""
        instance = self._vcs_instance()
        if instance is None:
            return {"ok": False, "error": "Select a profile first."}
        root = Path(instance["_root"])
        try:
            diff = snapshots.diff_snapshots(root, base_id, target_id)
        except (OSError, ValueError) as exc:
            return {"ok": False, "error": str(exc)}
        return {
            "ok": True,
            "base": str(base_id),
            "target": str(target_id),
            "diff": diff,
        }

    def vcs_snapshot(self, message=""):
        instance = self._vcs_instance()
        if instance is None:
            return {"ok": False, "error": "Select a profile first."}
        slug = instance["_slug"]
        if self._vcs_running(slug):
            return {"ok": False,
                    "error": "Stop the game before saving a version."}
        root = Path(instance["_root"])
        try:
            entry = snapshots.create_snapshot(root, message)
        except OSError as exc:
            log.warning("snapshot failed for %r: %s", slug, exc)
            return {"ok": False,
                    "error": f"Could not save the version: {exc}"}
        count = int(entry.get("files") or 0)
        label = entry.get("message") or "Snapshot"
        log.info("vcs snapshot: profile=%r id=%s files=%d",
                 slug, entry.get("id"), count)
        return {
            "ok": True,
            "message": f'Saved "{label}" - {count} file'
                       f'{"" if count == 1 else "s"}.',
            "vcs": self._vcs_payload(slug),
            "state": self.state(),
        }

    def vcs_restore(self, snapshot_id):
        instance = self._vcs_instance()
        if instance is None:
            return {"ok": False, "error": "Select a profile first."}
        slug = instance["_slug"]
        if self._vcs_running(slug):
            return {"ok": False,
                    "error": "Stop the game before restoring a version."}
        root = Path(instance["_root"])
        target = snapshots.read_manifest(root, snapshot_id)
        if target is None:
            return {"ok": False, "error": "That version was not found."}
        index = snapshots.read_index(root)
        auto_saved = None
        if index["head"]:
            current = snapshots.status(root, index["head"])
            if current.get("total"):
                try:
                    auto_saved = snapshots.create_snapshot(
                        root, f'Before restoring "{target.get("message")}"')
                except OSError as exc:
                    log.warning("pre-restore snapshot failed: %s", exc)
        try:
            restored = snapshots.restore_snapshot(root, snapshot_id)
        except (OSError, ValueError, RuntimeError) as exc:
            log.warning("snapshot restore failed for %r: %s", slug, exc)
            return {"ok": False, "error": str(exc),
                    "vcs": self._vcs_payload(slug)}
        self.refresh_instances(select=slug)
        label = target.get("message") or "Version"
        message = (f'Restored "{label}" - {restored["written"]} file'
                   f'{"" if restored["written"] == 1 else "s"} written')
        if restored["removed"]:
            message += f", {restored['removed']} removed"
        if auto_saved:
            message += ' (the previous state was saved first)'
        return {
            "ok": True,
            "message": message + ".",
            "vcs": self._vcs_payload(slug),
            "state": self.state(),
        }

    def vcs_delete(self, snapshot_id):
        instance = self._vcs_instance()
        if instance is None:
            return {"ok": False, "error": "Select a profile first."}
        if self._vcs_running(instance["_slug"]):
            return {"ok": False,
                    "error": "Stop the game before deleting a version."}
        root = Path(instance["_root"])
        try:
            snapshots.delete_snapshot(root, snapshot_id)
        except (OSError, ValueError, RuntimeError) as exc:
            return {"ok": False, "error": str(exc),
                    "vcs": self._vcs_payload(instance["_slug"])}
        return {"ok": True, "message": "Version deleted.",
                "vcs": self._vcs_payload(instance["_slug"])}

    def vcs_connect(self):
        try:
            folder = pick_folder(
                "Choose a folder for build versions (for example Google Drive)",
                str(Path.home()))
        except OSError as exc:
            return {"ok": False,
                    "error": f"Could not open the folder picker: {exc}"}
        if not folder:
            return {"ok": False, "cancelled": True,
                    "vcs": self._vcs_payload()}
        self.vcs_folder = str(folder)
        self._save()
        log.info("vcs sync folder: %r", self.vcs_folder)
        return {"ok": True,
                "message": f"Versions will sync through {folder}.",
                "vcs": self._vcs_payload(),
                "state": self.state()}

    def vcs_disconnect(self):
        self.vcs_folder = ""
        self._save()
        return {"ok": True, "message": "Sync folder disconnected.",
                "vcs": self._vcs_payload(), "state": self.state()}

    def vcs_sync(self, slug=""):
        instance = self._vcs_instance(slug)
        if instance is None:
            return {"ok": False, "error": "Select a profile first."}
        folder = str(getattr(self, "vcs_folder", "") or "")
        if not folder:
            return {"ok": False, "error": "Connect a sync folder first."}
        try:
            result = snapshots.push_to_folder(
                Path(instance["_root"]), folder, instance["_slug"])
        except (OSError, ValueError) as exc:
            return {"ok": False, "error": str(exc),
                    "vcs": self._vcs_payload(instance["_slug"])}
        message = (f'Uploaded {result["uploaded"]} version'
                   f'{"" if result["uploaded"] == 1 else "s"} to the sync folder.')
        if result.get("missing"):
            message += (f' {result["missing"]} version(s) were skipped because '
                        "their files are missing.")
        return {"ok": True, "message": message,
                "vcs": self._vcs_payload(instance["_slug"])}

    def vcs_pull(self, slug=""):
        instance = self._vcs_instance(slug)
        if instance is None:
            return {"ok": False, "error": "Select a profile first."}
        folder = str(getattr(self, "vcs_folder", "") or "")
        if not folder:
            return {"ok": False, "error": "Connect a sync folder first."}
        if self._vcs_running(instance["_slug"]):
            return {"ok": False,
                    "error": "Stop the game before importing versions."}
        try:
            result = snapshots.pull_from_folder(
                Path(instance["_root"]), folder, instance["_slug"])
        except (OSError, ValueError) as exc:
            return {"ok": False, "error": str(exc),
                    "vcs": self._vcs_payload(instance["_slug"])}
        message = (f'Imported {result["imported"]} version'
                   f'{"" if result["imported"] == 1 else "s"} from the sync folder.')
        if result.get("missing"):
            message += (f' {result["missing"]} version(s) were skipped because '
                        "their files are missing.")
        return {"ok": True, "message": message,
                "vcs": self._vcs_payload(instance["_slug"])}
