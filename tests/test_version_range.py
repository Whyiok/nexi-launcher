"""Tests for the Minecraft version ranges declared by mod jars."""

import unittest

from nexi.version_range import is_release_version, matches_any, matches_range


class VersionRangeTests(unittest.TestCase):
    def test_maven_ranges(self):
        # Forge and NeoForge write [1.21,1.21.1) for "up to 1.21.1".
        self.assertTrue(matches_range("1.21.1", "[1.21,1.21.1)"))
        self.assertTrue(matches_range("1.21", "[1.21,1.21.1)"))
        self.assertFalse(matches_range("1.21.2", "[1.21,1.21.1)"))
        # Patch-to-patch ranges keep the strict upper bound.
        self.assertFalse(matches_range("1.20.5", "[1.20.4,1.20.5)"))
        # A line-level bound still excludes the next minor release.
        self.assertFalse(matches_range("1.21", "[1.20,1.21)"))
        self.assertTrue(matches_range("1.20.4", "[1.20,1.21)"))
        self.assertTrue(matches_range("26.3", "[26.2,26.3]"))

    def test_fabric_ranges(self):
        self.assertTrue(matches_range("1.21.1", ">=1.21 <1.21.2"))
        self.assertFalse(matches_range("1.21.2", ">=1.21 <1.21.2"))
        self.assertTrue(matches_range("1.21.1", "^1.21"))
        self.assertTrue(matches_range("1.21.1", "1.21"))
        self.assertFalse(matches_range("1.21.2", "1.21.1"))
        self.assertTrue(matches_range("1.21.1", "1.21.x"))

    def test_snapshots_are_not_compared(self):
        self.assertFalse(is_release_version("25w14a"))
        self.assertFalse(is_release_version("1.21.4-pre1"))
        self.assertTrue(is_release_version("1.21.1"))
        self.assertTrue(is_release_version("26.3"))

    def test_missing_metadata_is_compatible(self):
        self.assertTrue(matches_any("1.21.1", []))
        self.assertTrue(matches_any("1.21.1", ["", " "]))


if __name__ == "__main__":
    unittest.main()
