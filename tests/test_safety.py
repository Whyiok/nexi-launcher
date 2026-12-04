"""Safety tests for paths, trash and file writes.

Run with: python -m unittest discover -s tests -v
No third-party packages are needed.
"""

import json
import tempfile
import unittest
from pathlib import Path

from nexi import modpacks
from nexi.api import files as files_module
from nexi.api.files import FilesApi
from nexi.util import atomic_write_text


class ZipMemberTargetTests(unittest.TestCase):
    """Archives must never escape the folder they are extracted into."""

    def setUp(self):
        self.base = Path(tempfile.mkdtemp(prefix="nexi-zip-"))

    def tearDown(self):
        import shutil
        shutil.rmtree(self.base, ignore_errors=True)

    def test_rejects_traversal(self):
        for name in ("../evil.txt", "..\\evil.txt", "a/../../evil.txt",
                     "mods/../../../evil.txt"):
            with self.subTest(name=name):
                self.assertIsNone(modpacks._zip_member_target(self.base, name))

    def test_rejects_absolute_and_drive_paths(self):
        for name in ("/etc/passwd", "C:/Windows/system32/evil.dll",
                     "\\\\server\\share\\evil", "~/secret"):
            with self.subTest(name=name):
                self.assertIsNone(modpacks._zip_member_target(self.base, name))

    def test_rejects_empty_and_directory_entries(self):
        for name in ("", "   ", "mods/", "./"):
            with self.subTest(name=name):
                self.assertIsNone(modpacks._zip_member_target(self.base, name))

    def test_accepts_plain_members(self):
        target = modpacks._zip_member_target(self.base, "mods/example.jar")
        self.assertIsNotNone(target)
        self.assertTrue(str(target).startswith(str(self.base.resolve())))


class FilesPathTests(unittest.TestCase):
    """Profile-relative paths must stay inside the profile."""

    def setUp(self):
        self.root = Path(tempfile.mkdtemp(prefix="nexi-root-")).resolve()

    def tearDown(self):
        import shutil
        shutil.rmtree(self.root, ignore_errors=True)

    def test_rejects_traversal(self):
        for path in ("..", "../secret", "a/../../secret", "..\\secret"):
            with self.subTest(path=path):
                target, rel = FilesApi._files_target(self.root, path)
                self.assertIsNone(target)
                self.assertEqual(rel, "")

    def test_accepts_nested_path(self):
        target, rel = FilesApi._files_target(self.root, "config/options.txt")
        self.assertIsNotNone(target)
        self.assertEqual(rel, "config/options.txt")
        target.relative_to(self.root)


class TrashTests(unittest.TestCase):
    def setUp(self):
        import shutil
        self.tmp = Path(tempfile.mkdtemp(prefix="nexi-trash-"))
        self.root = self.tmp / "profile"
        self.root.mkdir()
        self._old_trash = files_module.TRASH_DIR
        files_module.TRASH_DIR = self.tmp / "trash"
        self._shutil = shutil

        class _Profile(FilesApi):
            def _files_root(self_inner):
                return self.root

        self.api = _Profile()

    def tearDown(self):
        files_module.TRASH_DIR = self._old_trash
        self._shutil.rmtree(self.tmp, ignore_errors=True)

    def test_delete_list_restore(self):
        target = self.root / "config" / "options.txt"
        target.parent.mkdir()
        target.write_text("fov:70", encoding="utf-8")

        result = self.api.profile_file_delete("config/options.txt")
        self.assertTrue(result["ok"], result)
        self.assertFalse(target.exists())

        listed = self.api.profile_trash()
        self.assertTrue(listed["ok"], listed)
        self.assertEqual(len(listed["items"]), 1)
        item = listed["items"][0]
        self.assertEqual(item["name"], "options.txt")
        self.assertEqual(item["path"], "config/options.txt")

        restored = self.api.profile_trash_restore(item["id"])
        self.assertTrue(restored["ok"], restored)
        self.assertEqual(target.read_text(encoding="utf-8"), "fov:70")
        self.assertEqual(self.api.profile_trash()["items"], [])

    def test_restore_does_not_overwrite(self):
        target = self.root / "a.txt"
        target.write_text("old", encoding="utf-8")
        self.api.profile_file_delete("a.txt")
        item = self.api.profile_trash()["items"][0]
        target.write_text("new", encoding="utf-8")

        restored = self.api.profile_trash_restore(item["id"])
        self.assertTrue(restored["ok"], restored)
        self.assertNotEqual(restored["path"], "a.txt")
        self.assertEqual(target.read_text(encoding="utf-8"), "new")
        self.assertTrue((self.root / restored["path"]).is_file())

    def test_empty_trash(self):
        target = self.root / "b.txt"
        target.write_text("x", encoding="utf-8")
        self.api.profile_file_delete("b.txt")
        self.assertTrue(self.api.profile_trash_empty()["ok"])
        self.assertEqual(self.api.profile_trash()["items"], [])

    def test_restore_gives_up_when_all_names_are_taken(self):
        target = self.root / "a.txt"
        target.write_text("old", encoding="utf-8")
        self.api.profile_file_delete("a.txt")
        item = self.api.profile_trash()["items"][0]
        target.write_text("new", encoding="utf-8")
        for index in range(2, 100):
            (self.root / f"a (restored {index}).txt").write_text(
                "x", encoding="utf-8")
        result = self.api.profile_trash_restore(item["id"])
        self.assertFalse(result["ok"])
        self.assertTrue(self.api.profile_trash()["items"])

    def test_rejects_bad_trash_id(self):
        for bad in ("", "../x", "a" * 40, "zzz"):
            with self.subTest(bad=bad):
                result = self.api.profile_trash_restore(bad)
                self.assertFalse(result["ok"])


class ModpackHashTests(unittest.TestCase):
    def test_verifier_matches_sha512_and_sha1(self):
        import hashlib
        from nexi import modpacks

        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "mod.jar"
            path.write_bytes(b"mod bytes")
            sha512 = hashlib.sha512(b"mod bytes").hexdigest()
            verify = modpacks._hash_verifier({"sha512": sha512})
            self.assertIsNotNone(verify)
            verify(path)

            sha1 = hashlib.sha1(b"mod bytes").hexdigest()
            verify_sha1 = modpacks._hash_verifier({"sha1": sha1})
            verify_sha1(path)

            bad = modpacks._hash_verifier({"sha512": "0" * 128})
            with self.assertRaises(ValueError):
                bad(path)

    def test_no_hashes_means_no_check(self):
        from nexi import modpacks

        self.assertIsNone(modpacks._hash_verifier({}))
        self.assertIsNone(modpacks._hash_verifier(None))
        self.assertIsNone(modpacks._hash_verifier({"sha512": "short"}))


class ImportFileTests(unittest.TestCase):
    def setUp(self):
        import base64
        import shutil
        self.tmp = Path(tempfile.mkdtemp(prefix="nexi-import-"))
        self.root = self.tmp / "profile"
        self.root.mkdir()
        self._shutil = shutil
        self._b64 = base64

        class _Profile(FilesApi):
            def _files_root(self_inner):
                return self.root

        self.api = _Profile()

    def tearDown(self):
        self._shutil.rmtree(self.tmp, ignore_errors=True)

    def test_imports_file_and_undo_removes_it(self):
        payload = self._b64.b64encode(b"mod bytes").decode("ascii")
        (self.root / "mods").mkdir()
        result = self.api.profile_file_import("mods", "example.jar", payload)
        self.assertTrue(result["ok"], result)
        target = self.root / "mods" / "example.jar"
        self.assertEqual(target.read_bytes(), b"mod bytes")
        self.assertTrue(self.api.profile_file_undo()["ok"])
        self.assertFalse(target.exists())

    def test_never_overwrites(self):
        payload = self._b64.b64encode(b"new").decode("ascii")
        first = self.api.profile_file_import("", "notes.txt", payload)
        second = self.api.profile_file_import("", "notes.txt", payload)
        self.assertTrue(first["ok"] and second["ok"])
        self.assertEqual(first["path"], "notes.txt")
        self.assertEqual(second["path"], "notes (2).txt")

    def test_rejects_unsafe_name_and_bad_payload(self):
        bad_name = self.api.profile_file_import("", "../../evil.txt", "QA==")
        self.assertFalse(bad_name["ok"])
        bad_payload = self.api.profile_file_import("", "a.txt", "%%%")
        self.assertFalse(bad_payload["ok"])
        empty = self.api.profile_file_import("", "b.txt", "")
        self.assertFalse(empty["ok"])


class AtomicWriteTests(unittest.TestCase):
    def test_replaces_and_leaves_no_temp(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "data.json"
            self.assertTrue(atomic_write_text(path, json.dumps({"a": 1})))
            self.assertEqual(json.loads(path.read_text(encoding="utf-8")),
                             {"a": 1})
            self.assertTrue(atomic_write_text(path, json.dumps({"a": 2})))
            self.assertEqual(json.loads(path.read_text(encoding="utf-8")),
                             {"a": 2})
            self.assertEqual(
                sorted(item.name for item in Path(tmp).iterdir()),
                ["data.json"])


if __name__ == "__main__":
    unittest.main()
