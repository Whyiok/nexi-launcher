"""Tests for build versions (the small local snapshot store).

Run with: python -m unittest discover -s tests -v
No third-party packages are needed.
"""

import json
import shutil
import tempfile
import unittest
from pathlib import Path

from nexi import snapshots


class SnapshotTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp(prefix="nexi-vcs-"))
        game = self.root / "minecraft"
        (game / "mods").mkdir(parents=True)
        (game / "config").mkdir()
        (self.root / "instance.json").write_text(
            json.dumps({"name": "Test build", "version": "1.21.4"}),
            encoding="utf-8")
        (game / "mods" / "sodium.jar").write_bytes(b"first")
        (game / "config" / "options.txt").write_text("fov:70",
                                                      encoding="utf-8")

    def tearDown(self):
        shutil.rmtree(self.root, ignore_errors=True)

    def _write(self, relative, data):
        path = self.root / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        if isinstance(data, str):
            path.write_text(data, encoding="utf-8")
        else:
            path.write_bytes(data)

    def test_snapshot_tracks_build_files_only(self):
        (self.root / "minecraft" / "saves" / "world").mkdir(parents=True)
        (self.root / "minecraft" / "saves" / "world" / "level.dat"
         ).write_bytes(b"world")
        entry = snapshots.create_snapshot(self.root, "first")
        manifest = snapshots.read_manifest(self.root, entry["id"])
        files = manifest["files"]
        self.assertIn("minecraft/mods/sodium.jar", files)
        self.assertIn("minecraft/config/options.txt", files)
        self.assertNotIn("minecraft/saves/world/level.dat", files)
        self.assertNotIn(".nexigit", " ".join(files))

    def test_objects_are_content_addressed(self):
        first = snapshots.create_snapshot(self.root, "first")
        second = snapshots.create_snapshot(self.root, "second")
        objects = list((self.root / ".nexigit" / "objects").rglob("*"))
        stored = [path for path in objects if path.is_file()]
        manifests = list((self.root / ".nexigit" / "manifests").glob("*.json"))
        self.assertEqual(len(stored), 2)
        self.assertEqual(len(manifests), 2)
        self.assertNotEqual(first["id"], second["id"])
        self.assertEqual(second["added"] + second["modified"]
                         + second["removed"], 0)

    def test_status_finds_working_tree_changes(self):
        first = snapshots.create_snapshot(self.root, "first")
        self._write("minecraft/mods/sodium.jar", b"changed")
        self._write("minecraft/mods/iris.jar", b"new")
        status = snapshots.status(self.root, first["id"])
        self.assertEqual(status["counts"],
                         {"added": 1, "modified": 1, "removed": 0})

    def test_diff_between_saved_versions(self):
        first = snapshots.create_snapshot(self.root, "first")
        self._write("minecraft/mods/sodium.jar", b"changed")
        self._write("minecraft/mods/iris.jar", b"new")
        (self.root / "minecraft" / "config" / "options.txt").unlink()
        second = snapshots.create_snapshot(self.root, "second")
        diff = snapshots.diff_snapshots(self.root, first["id"], second["id"])
        self.assertEqual(diff["counts"],
                         {"added": 1, "modified": 1, "removed": 1})
        kinds = {row["path"]: row["kind"] for row in diff["files"]}
        self.assertEqual(kinds["minecraft/mods/iris.jar"], "added")
        self.assertEqual(kinds["minecraft/mods/sodium.jar"], "modified")
        self.assertEqual(kinds["minecraft/config/options.txt"], "removed")
        self.assertEqual(
            snapshots.diff_snapshots(self.root, first["id"], first["id"])["total"],
            0)

    def test_diff_rejects_unknown_version(self):
        first = snapshots.create_snapshot(self.root, "first")
        with self.assertRaises(ValueError):
            snapshots.diff_snapshots(self.root, first["id"], "missing")

    def test_restore_returns_files_and_profile(self):
        first = snapshots.create_snapshot(self.root, "first")
        self._write("minecraft/mods/sodium.jar", b"changed")
        self._write("minecraft/mods/iris.jar", b"new")
        (self.root / "instance.json").write_text(
            json.dumps({"name": "Renamed", "version": "1.20.1"}),
            encoding="utf-8")
        self._write("minecraft/config/options.txt", "fov:90")
        snapshots.create_snapshot(self.root, "second")

        result = snapshots.restore_snapshot(self.root, first["id"])
        self.assertEqual((self.root / "minecraft" / "mods" / "sodium.jar")
                         .read_bytes(), b"first")
        self.assertFalse((self.root / "minecraft" / "mods" / "iris.jar")
                         .exists())
        self.assertEqual((self.root / "minecraft" / "config" / "options.txt")
                         .read_text(encoding="utf-8"), "fov:70")
        profile = json.loads((self.root / "instance.json").read_text(
            encoding="utf-8"))
        self.assertEqual(profile["name"], "Test build")
        self.assertEqual(profile["version"], "1.21.4")
        self.assertEqual(result["written"], 2)
        self.assertEqual(result["removed"], 1)
        self.assertEqual(snapshots.read_index(self.root)["head"], first["id"])

    def test_delete_collects_unreferenced_objects(self):
        first = snapshots.create_snapshot(self.root, "first")
        self._write("minecraft/mods/sodium.jar", b"second content")
        second = snapshots.create_snapshot(self.root, "second")
        snapshots.delete_snapshot(self.root, second["id"])
        objects = [path for path in
                   (self.root / ".nexigit" / "objects").rglob("*")
                   if path.is_file()]
        manifest = snapshots.read_manifest(self.root, first["id"])
        self.assertEqual({entry["hash"] for entry in manifest["files"].values()},
                         {path.name for path in objects})

    def test_folder_sync_round_trip(self):
        shared = Path(tempfile.mkdtemp(prefix="nexi-vcs-sync-"))
        try:
            first = snapshots.create_snapshot(self.root, "first")
            pushed = snapshots.push_to_folder(self.root, shared, "test-build")
            self.assertEqual(pushed["snapshots"], 1)
            self.assertTrue((shared / "Nexi Builds" / "test-build"
                             / ".nexigit" / "index.json").is_file())

            other = Path(tempfile.mkdtemp(prefix="nexi-vcs-other-"))
            try:
                (other / "minecraft").mkdir()
                pulled = snapshots.pull_from_folder(other, shared,
                                                    "test-build")
                self.assertEqual(pulled["imported"], 1)
                manifest = snapshots.read_manifest(other, first["id"])
                self.assertIsNotNone(manifest)
                restored = snapshots.restore_snapshot(other, first["id"])
                self.assertEqual(restored["written"], 2)
            finally:
                shutil.rmtree(other, ignore_errors=True)
        finally:
            shutil.rmtree(shared, ignore_errors=True)


if __name__ == "__main__":
    unittest.main()
