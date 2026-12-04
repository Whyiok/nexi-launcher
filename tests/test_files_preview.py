"""Preview and edit limits of the Files tab."""

import tempfile
import unittest
from pathlib import Path

from nexi.api import files as files_module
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
        (self.root / "a.txt").write_text("Привет, мир", encoding="utf-8")
        result = self.api.profile_file_read("a.txt")
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["text"], "Привет, мир")
        self.assertFalse(result["partial"])

    def test_small_cp1251_file(self):
        (self.root / "b.txt").write_bytes("Привет".encode("cp1251"))
        result = self.api.profile_file_read("b.txt")
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["text"], "Привет")

    def test_large_file_is_partial_and_read_only(self):
        text = "€" * 400_000  # 1.2 MB of three-byte characters
        (self.root / "big.txt").write_text(text, encoding="utf-8")
        result = self.api.profile_file_read("big.txt")
        self.assertTrue(result["ok"], result)
        self.assertTrue(result["partial"])
        self.assertLessEqual(len(result["text"].encode("utf-8")),
                             files_module.MAX_TEXT_BYTES)
        # The 1 MB cut can land inside a character; it must not produce
        # replacement characters in an otherwise valid UTF-8 file.
        self.assertNotIn("\ufffd", result["text"])
        self.assertTrue(result["text"].startswith("€€€"))

    def test_binary_file_is_refused(self):
        (self.root / "data.bin").write_bytes(b"\x00\x01\x02")
        result = self.api.profile_file_read("data.bin")
        self.assertFalse(result["ok"])

    def test_large_file_cannot_be_edited(self):
        (self.root / "big.txt").write_text("x" * (files_module.MAX_TEXT_BYTES + 1),
                                           encoding="utf-8")
        result = self.api.profile_file_write("big.txt", "short")
        self.assertFalse(result["ok"])


if __name__ == "__main__":
    unittest.main()
