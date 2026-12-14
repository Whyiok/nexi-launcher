"""Tests for the optional Rust accelerators and their Python fallbacks."""

import hashlib
import json
import tempfile
import unittest
from pathlib import Path

from PIL import Image

from nexi import native, worldmap
from nexi.vanilla import _intact_map


class Sha1FilesTests(unittest.TestCase):
    def test_matches_hashlib_and_reports_unreadable_files(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            first = root / "first.bin"
            first.write_bytes(b"nexi")
            second = root / "second.bin"
            second.write_bytes(b"x" * 5000)
            missing = root / "missing.bin"

            digests = native.sha1_files([str(first), str(second), str(missing)])

        self.assertEqual(digests[0], hashlib.sha1(b"nexi").hexdigest())
        self.assertEqual(digests[1], hashlib.sha1(b"x" * 5000).hexdigest())
        self.assertEqual(digests[2], "")


class IntactMapTests(unittest.TestCase):
    def test_size_and_digest_checks(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            good = root / "good.bin"
            good.write_bytes(b"payload")
            wrong_size = root / "wrong.bin"
            wrong_size.write_bytes(b"short")
            wrong_digest = root / "digest.bin"
            wrong_digest.write_bytes(b"payload")
            digest = hashlib.sha1(b"payload").hexdigest()

            jobs = [
                ("url", good, len(b"payload"), digest),
                ("url", wrong_size, 99, digest),
                ("url", wrong_digest, len(b"payload"), "0" * 40),
                ("url", root / "absent.bin", 1, digest),
                ("url", wrong_digest, None, ""),
            ]
            state = _intact_map(jobs)

        self.assertTrue(state[str(good)])
        self.assertFalse(state[str(wrong_size)])
        self.assertFalse(state[str(wrong_digest)])
        self.assertFalse(state[str(root / "absent.bin")])


class IsometricTests(unittest.TestCase):
    """The compiled renderer must produce the same pixels as the fallback."""

    @staticmethod
    def _scene(root: Path, cols: int, rows: int):
        atlas = Image.new("RGBA", (512, 512), (0, 0, 0, 0))
        for index in range(1, 256):
            colour = (index * 7 % 256, index * 13 % 256, index * 29 % 256)
            alpha = 172 if index == 3 else 255
            tile = Image.new("RGBA", (32, 32), (*colour, alpha))
            atlas.paste(tile, ((index % 16) * 32, (index // 16) * 32))
        atlas_path = root / "atlas.png"
        atlas.save(atlas_path, "PNG")

        height = Image.new("RGBA", (cols, rows), (0, 0, 0, 0))
        blocks = Image.new("RGBA", (cols, rows), (0, 0, 0, 0))
        for row in range(rows):
            for col in range(cols):
                level = 40 + (col * 3 + row * 5) % 90
                encoded = level + worldmap.ISO_HEIGHT_OFFSET
                height.putpixel((col, row),
                                (encoded & 0xFF, encoded >> 8, 0, 255))
                blocks.putpixel((col, row), ((col + row) % 12 + 1, 0, 0, 255))
        height_path = root / "world-h.png"
        block_path = root / "world-b.png"
        height.save(height_path, "PNG")
        blocks.save(block_path, "PNG")
        return height_path, block_path, atlas_path

    def test_fallback_matches_native(self):
        if not native.available():
            self.skipTest("native extension is not built")
        cols, rows, sea, peak = 32, 24, 63, 130
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            height_path, block_path, atlas_path = self._scene(root, cols, rows)
            rendered = worldmap.build_isometric(height_path, block_path,
                                                atlas_path, cols, rows, sea, peak)
            native_bytes = Image.open(rendered).convert("RGBA").tobytes()

            out_w, out_h = worldmap._iso_size(cols, rows, peak)
            fallback_path = root / "fallback.png"
            worldmap._iso_pillow(height_path, block_path,
                                 native.tile_table(atlas_path), cols, rows,
                                 sea, peak, fallback_path, out_w, out_h)
            fallback_bytes = Image.open(fallback_path).convert("RGBA").tobytes()

        self.assertEqual(len(native_bytes), len(fallback_bytes))
        self.assertEqual(native_bytes, fallback_bytes)

    def test_tile_table_matches_single_tile_average(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            atlas = Image.new("RGBA", (512, 512), (0, 0, 0, 0))
            atlas.paste(Image.new("RGBA", (32, 32), (10, 200, 30, 255)), (64, 96))
            atlas_path = root / "atlas.png"
            atlas.save(atlas_path, "PNG")
            table = native.tile_table(atlas_path)

        self.assertEqual(len(table), 256 * 4)
        # Column 2, row 3 of the 16x16 grid is tile 50.
        self.assertEqual(tuple(table[50 * 4:50 * 4 + 4]), (10, 200, 30, 255))
        self.assertEqual(tuple(table[0:4]), (0, 0, 0, 0))


class IsoCacheTests(unittest.TestCase):
    """Cached 3D maps must be re-rendered once after the renderer change."""

    def test_missing_iso_version_triggers_one_render(self):
        from unittest import mock

        from nexi import mctex

        cols, rows, peak = 8, 6, 90
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            cache = root / "cache"
            cache.mkdir()
            world = root / "world"
            world.mkdir()
            (world / "level.dat").write_bytes(b"")

            atlas = Image.new("RGBA", (512, 512), (60, 120, 60, 255))
            atlas_path = cache / "atlas-test.png"
            atlas.save(atlas_path, "PNG")

            base = ("test-abc123-"
                    + hashlib.sha1(b"any").hexdigest()[:8])
            height_path = cache / f"{base}-h.png"
            block_path = cache / f"{base}-b.png"
            height = Image.new("RGBA", (cols, rows), (0, 0, 0, 0))
            blocks = Image.new("RGBA", (cols, rows), (0, 0, 0, 0))
            for row in range(rows):
                for col in range(cols):
                    encoded = 70 + col + row + worldmap.ISO_HEIGHT_OFFSET
                    height.putpixel((col, row), (encoded & 0xFF, encoded >> 8, 0, 255))
                    blocks.putpixel((col, row), (5, 5, 0, 255))
            height.save(height_path, "PNG")
            blocks.save(block_path, "PNG")
            meta_path = cache / f"{base}.json"
            meta_path.write_text(json.dumps({
                "pixels": [cols, rows], "step": 1, "origin": [0, 0],
                "bounds": [cols, rows], "blocks": [cols, rows],
                "sea_level": worldmap.SEA_LEVEL, "height_offset": 1024,
                "min_height": 1, "max_height": peak, "chunks": 1,
                "atlas_file": atlas_path.name, "atlas_tile": mctex.ATLAS_TILE,
                "dirt_tile": 0, "version": "",
            }), encoding="utf-8")

            frame = {"name": "test", "stamp": "abc123"}
            with mock.patch.object(worldmap, "CACHE_DIR", cache), \
                    mock.patch.object(worldmap, "_frame", return_value=frame):
                first = worldmap.build_3d(world, "")
                saved = json.loads(meta_path.read_text(encoding="utf-8"))
                iso_path = first["iso_path"]
                self.assertTrue(iso_path.is_file())
                self.assertEqual(saved.get("iso_version"),
                                 worldmap.ISO_VERSION)
                self.assertTrue(first["cached"])
                rendered_at = iso_path.stat().st_mtime_ns

                worldmap.build_3d(world, "")
                self.assertEqual(iso_path.stat().st_mtime_ns, rendered_at)


if __name__ == "__main__":
    unittest.main()
