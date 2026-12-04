"""Update helper tests: install, rollback and kept user data."""

import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from nexi import update


def _make_build(folder: Path, marker: str) -> None:
    folder.mkdir(parents=True, exist_ok=True)
    (folder / "NexiLauncher.exe").write_bytes(f"exe-{marker}".encode())
    internal = folder / "_internal"
    internal.mkdir(exist_ok=True)
    (internal / "build.txt").write_text(marker, encoding="utf-8")


class ReplaceDirTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="nexi-update-"))
        self.source = self.tmp / "source"
        self.target = self.tmp / "install"
        _make_build(self.source, "new")
        _make_build(self.target, "old")
        # Portable data lives inside the install and must survive an update.
        self.data = self.target / "data"
        self.data.mkdir()
        (self.data / "settings.json").write_text("{}", encoding="utf-8")

    def tearDown(self):
        import shutil
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _run(self):
        fake = self.source / "NexiLauncher.exe"
        with mock.patch.object(sys, "executable", str(fake)):
            update._replace_dir(self.target)

    def test_installs_new_build_and_keeps_data(self):
        self._run()
        self.assertEqual((self.target / "_internal" / "build.txt")
                         .read_text(encoding="utf-8"), "new")
        self.assertEqual((self.target / "NexiLauncher.exe").read_bytes(),
                         b"exe-new")
        self.assertTrue((self.data / "settings.json").is_file())
        self.assertFalse((self.target / update.UPDATE_BACKUP_NAME).exists())
        self.assertFalse((self.target / "NexiLauncher.exe.new").exists())

    def test_failed_copy_rolls_back(self):
        with mock.patch.object(update, "_copy_tree_retry",
                               side_effect=update.UpdateError("disk full")):
            with self.assertRaises(update.UpdateError):
                self._run()
        self.assertEqual((self.target / "_internal" / "build.txt")
                         .read_text(encoding="utf-8"), "old")
        self.assertEqual((self.target / "NexiLauncher.exe").read_bytes(),
                         b"exe-old")
        self.assertTrue((self.data / "settings.json").is_file())
        self.assertFalse((self.target / "NexiLauncher.exe.new").exists())
        self.assertFalse((self.target / update.UPDATE_BACKUP_NAME).exists())

    def test_interrupted_update_is_rolled_back_on_retry(self):
        backup = self.target / update.UPDATE_BACKUP_NAME
        _make_build(backup, "saved")
        (backup / update.UPDATE_MARKER).write_text("x", encoding="utf-8")
        # Simulate a half-copied new build sitting in _internal.
        (self.target / "_internal" / "build.txt").write_text("partial",
                                                             encoding="utf-8")
        self._run()
        self.assertEqual((self.target / "_internal" / "build.txt")
                         .read_text(encoding="utf-8"), "new")
        self.assertTrue((self.data / "settings.json").is_file())


if __name__ == "__main__":
    unittest.main()
