"""Preview and edit limits of the Files tab."""

import tempfile
import unittest
from pathlib import Path

from nexi.api.files import FilesApi


class _Profile(FilesApi):
    def __init__(self, root: Path):
        self.root = root

    def _files_root(self):
        return self.root


class PreviewTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="nexi-preview-")
        self.root = Path(self.tmp.name)
        self.api = _Profile(self.root)

    def tearDown(self):
        self.tmp.cleanup()

    def test_small_utf8_file(self):
        (self.root / "a.txt").write_text("привет, мир", encoding="utf-8")
        result = self.api.profile_file_read("a.txt")
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["text"], "привет, мир")

    def test_small_cp1251_file(self):
        (self.root / "b.txt").write_bytes("привет".encode("cp1251"))
        result = self.api.profile_file_read("b.txt")
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["text"], "привет")

    def test_large_file_is_read_in_full(self):
        text = "т" * 400_000  # 1.2 MB of three-byte characters
        (self.root / "big.txt").write_text(text, encoding="utf-8")
        result = self.api.profile_file_read("big.txt")
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["text"], text)
        self.assertEqual(result["size"], len(text.encode("utf-8")))
        self.assertNotIn("partial", result)

    def test_binary_file_is_refused(self):
        (self.root / "data.bin").write_bytes(b"\x00\x01\x02")
        result = self.api.profile_file_read("data.bin")
        self.assertFalse(result["ok"])

    def test_large_file_can_be_edited(self):
        text = "x" * (2 * 1024 * 1024)
        target = self.root / "big.txt"
        target.write_text(text, encoding="utf-8")
        result = self.api.profile_file_write("big.txt", "short")
        self.assertTrue(result["ok"], result)
        self.assertEqual(target.read_text(encoding="utf-8"), "short")
        self.assertTrue(self.api.profile_file_undo()["ok"])
        self.assertEqual(target.read_text(encoding="utf-8"), text)


if __name__ == "__main__":
    unittest.main()
