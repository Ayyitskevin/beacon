import tempfile
import unittest
from pathlib import Path

from scripts.qualification.pbdep import fixture_recovery as recovery


class FixtureRecoveryTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.receipt = {}
        self.trees = []
        for group, prefixes in recovery._PREFIXES.items():
            parent = Path(self.temp.name) / group
            parent.mkdir(mode=0o700)
            st = parent.stat()
            self.receipt[group] = {"path": str(parent), "dev": str(st.st_dev), "ino": str(st.st_ino)}
            for prefix in prefixes:
                root = parent / ("pbdep-b05-" + prefix + "-1234abcd")
                root.mkdir()
                (root / "data").write_bytes(b"synthetic")
                self.trees.append(root)
        self.snapshot = recovery.observe(self.receipt, interrupted=True)

    def test_resume_partial_cleanup_and_repeat(self):
        (self.trees[0] / "data").unlink()
        self.assertEqual(recovery.restore(self.receipt, self.snapshot), 6)
        self.assertEqual(recovery.restore(self.receipt, self.snapshot), 0)
        normal = recovery.observe(self.receipt, interrupted=False)
        self.assertEqual(recovery.restore(self.receipt, normal), 0)

    def test_unexpected_replacement_preserved_before_any_cleanup(self):
        root = self.trees[-1]
        (root / "data").rename(root / "held")
        (root / "data").write_bytes(b"replacement")
        with self.assertRaises(ValueError):
            recovery.restore(self.receipt, self.snapshot)
        self.assertTrue(all(t.exists() for t in self.trees))
        self.assertEqual((root / "data").read_bytes(), b"replacement")
