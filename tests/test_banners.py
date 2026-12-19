"""Tests for the default profile banner artwork."""

import json
import tempfile
import unittest
from pathlib import Path

from nexi import banners
from nexi.instances import profile_needs_banner


PNG = b"\x89PNG\r\n\x1a\n" + b"0" * 2048

JPEG = b"\xff\xd8\xff" + b"0" * 2048

HTML = b"<html><body>not an image</body></html>"


class BannerTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.folder = Path(temp.name)
        old_dir = banners.BANNERS_DIR
        banners.BANNERS_DIR = self.folder
        self.addCleanup(setattr, banners, "BANNERS_DIR", old_dir)
        old_notes = banners._notes
        banners._notes = None
        self.addCleanup(setattr, banners, "_notes", old_notes)
        old_failed = banners._notes_failed_at
        banners._notes_failed_at = 0.0
        self.addCleanup(setattr, banners, "_notes_failed_at", old_failed)
        old_retry = banners._retry_after
        banners._retry_after = 0.0
        self.addCleanup(setattr, banners, "_retry_after", old_retry)
        self.calls = []
        old_get = banners.http_get
        self.addCleanup(setattr, banners, "http_get", old_get)

    def install(self, payloads):
        """Answer the given URL fragments with JSON or raw bytes."""

        def get(url, timeout=None):
            self.calls.append(url)
            for fragment, value in payloads.items():
                if fragment in url:
                    if isinstance(value, bytes):
                        return value
                    return json.dumps(value).encode("utf-8")
            raise OSError(f"unexpected URL: {url}")

        banners.http_get = get

    def test_patch_note_screenshot_is_preferred(self):
        notes = {"entries": [{
            "version": "1.21.4",
            "contentPath": "javaPatchNotes/note.json",
            "image": {"url": "/v2/images/header540.jpg"},
        }]}
        note = {"body": '<img alt="x"src='
                        'https://launchercontent.mojang.com/v2/images/'
                        '1.21.4canopy.jpg>'}
        self.install({
            banners.PATCH_NOTES_URL: notes,
            "javaPatchNotes/note.json": note,
            "1.21.4canopy.jpg": JPEG,
        })

        path = banners.default_banner("1.21.4")

        self.assertEqual(path, self.folder / "1.21.4.jpg")
        self.assertEqual(path.read_bytes(), JPEG)
        self.assertFalse(any("header540" in url for url in self.calls))

        # The cache is reused instead of downloading the same version again.
        before = len(self.calls)
        self.assertEqual(banners.default_banner("1.21.4"), path)
        self.assertEqual(len(self.calls), before)

    def test_square_header_art_is_the_last_resort(self):
        notes = {"entries": [{
            "version": "1.20.1",
            "contentPath": "javaPatchNotes/old.json",
            "image": {"url": "/v2/images/header.jpg"},
        }]}
        self.install({
            banners.PATCH_NOTES_URL: notes,
            "javaPatchNotes/old.json": {"body": "<p>No screenshots here.</p>"},
            "v2/images/header.jpg": JPEG,
        })

        path = banners.default_banner("1.20.1")

        self.assertEqual(path, self.folder / "1.20.1.jpg")
        self.assertTrue(any("v2/images/header.jpg" in url
                            for url in self.calls))

    def test_wiki_screenshot_beats_the_square_art(self):
        notes = {"entries": [{
            "version": "1.7.10",
            "contentPath": "javaPatchNotes/old.json",
            "image": {"url": "/v2/images/header.jpg"},
        }]}
        wiki = {"query": {"pages": [{"thumbnail": {
            "source": "https://minecraft.wiki/images/Java_Edition_1.7.10.png",
        }}]}}
        self.install({
            banners.PATCH_NOTES_URL: notes,
            "javaPatchNotes/old.json": {"body": "<p>No screenshots here.</p>"},
            banners.WIKI_API: wiki,
            "minecraft.wiki/images/Java_Edition_1.7.10.png": PNG,
            "v2/images/header.jpg": PNG,
        })

        path = banners.default_banner("1.7.10")

        self.assertEqual(path, self.folder / "1.7.10.png")
        self.assertEqual(path.read_bytes(), PNG)

    def test_unknown_version_returns_none(self):
        self.install({
            banners.PATCH_NOTES_URL: {"entries": []},
            banners.WIKI_API: {"query": {"pages": []}},
        })

        self.assertIsNone(banners.default_banner("1.0-not-real"))

    def test_non_image_answers_are_rejected(self):
        notes = {"entries": [{
            "version": "1.21.4",
            "contentPath": "javaPatchNotes/note.json",
            "image": {"url": "/v2/images/header.jpg"},
        }]}
        self.install({
            banners.PATCH_NOTES_URL: notes,
            "javaPatchNotes/note.json": {"body": ""},
            banners.WIKI_API: {"query": {"pages": []}},
            "v2/images/header.jpg": HTML,
        })

        self.assertIsNone(banners.default_banner("1.21.4"))
        self.assertEqual(list(self.folder.iterdir()), [])

    def test_wiki_page_titles(self):
        self.assertEqual(banners._wiki_title("1.15.2-pre1"),
                         "Java Edition 1.15.2 Pre-Release 1")
        self.assertEqual(banners._wiki_title("1.21.4-rc2"),
                         "Java Edition 1.21.4 Release Candidate 2")
        self.assertEqual(banners._wiki_title("25w14a"),
                         "Java Edition 25w14a")

    def test_failures_back_off_before_the_next_lookup(self):
        self.install({})

        self.assertIsNone(banners.default_banner("1.21.4"))
        self.assertTrue(self.calls)

        self.calls.clear()
        self.assertIsNone(banners.default_banner("1.20.1"))
        self.assertEqual(self.calls, [])

    def test_version_names_cannot_escape_the_cache_folder(self):
        self.assertEqual(banners._safe_name("../../evil"), "evil")
        self.assertEqual(banners._safe_name(""), "minecraft")

        self.install({
            banners.PATCH_NOTES_URL: {"entries": []},
            banners.WIKI_API: {"query": {"pages": []}},
        })
        self.assertIsNone(banners.default_banner("../../evil"))
        self.assertEqual(list(self.folder.iterdir()), [])


class BannerBackfillTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)

    def test_legacy_profile_without_banner_needs_one(self):
        self.assertTrue(profile_needs_banner(self.root, {"version": "1.21.4"}))

    def test_explicit_choice_is_never_overwritten(self):
        self.assertFalse(profile_needs_banner(
            self.root, {"version": "1.21.4", "banner": "banner.png"}))
        self.assertFalse(profile_needs_banner(
            self.root, {"version": "1.21.4", "banner": ""}))

    def test_existing_banner_file_blocks_the_backfill(self):
        (self.root / "banner.jpg").write_bytes(JPEG)
        self.assertFalse(profile_needs_banner(self.root, {"version": "1.21.4"}))


if __name__ == "__main__":
    unittest.main()
