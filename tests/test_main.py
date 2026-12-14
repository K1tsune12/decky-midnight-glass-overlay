"""Backend: keeps the overlay style block in mangoapp's config without
re-scanning /proc or re-reading the file while nothing changed."""
import importlib.util
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]


def load():
    sys.modules["decky"] = mock.MagicMock()
    spec = importlib.util.spec_from_file_location("mgo_main", ROOT / "main.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


STYLE = {"color": "000000", "alpha": 0.4}


class WriteTest(unittest.TestCase):
    def setUp(self):
        self.m = load()
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.cfg = os.path.join(self.tmp.name, "mangohud.conf")
        with open(self.cfg, "w") as f:
            f.write("fps\nframetime\n")
        p = mock.patch.object(self.m, "_find_config", return_value=self.cfg)
        p.start()
        self.addCleanup(p.stop)
        self.plugin = self.m.Plugin()

    def read(self):
        with open(self.cfg) as f:
            return f.read()

    def test_block_is_added_once_and_the_file_is_not_read_again(self):
        self.assertTrue(self.plugin._write(STYLE))
        self.assertIn("background_alpha=0.40", self.read())
        real_open = open
        reads = []

        def counting_open(path, *a, **k):
            reads.append(path)
            return real_open(path, *a, **k)
        with mock.patch("builtins.open", side_effect=counting_open):
            for _ in range(5):
                self.assertTrue(self.plugin._write(STYLE))
        self.assertEqual(reads, [], "unchanged file and style: nothing read")

    def test_steam_rewriting_the_file_gets_the_block_back(self):
        self.plugin._write(STYLE)
        with open(self.cfg, "w") as f:
            f.write("fps\ncpu_temp\n")  # Steam changed the overlay level
        os.utime(self.cfg, ns=(1, 1))
        self.plugin._write(STYLE)
        text = self.read()
        self.assertTrue(text.startswith("fps\ncpu_temp\n"))
        self.assertEqual(text.count(self.m.BEGIN), 1)

    def test_new_style_and_switching_off(self):
        self.plugin._write(STYLE)
        self.plugin._write({"color": "112233", "alpha": 0.8})
        self.assertIn("background_color=112233", self.read())
        self.plugin._write(None)
        self.assertNotIn(self.m.BEGIN, self.read())
        self.assertEqual(self.read(), "fps\nframetime\n")


class FindConfigTest(unittest.TestCase):
    def setUp(self):
        self.m = load()

    def test_mangoapp_is_kept_while_it_runs(self):
        scans = []
        alive = {"v": True}

        def listdir(path):
            scans.append(path)
            return ["1", "77", "self"]

        def fake_open(path, mode="r", *a, **k):
            if path == "/proc/77/comm":
                if not alive["v"]:
                    raise OSError
                return mock.mock_open(read_data="mangoapp\n")()
            if path == "/proc/1/comm":
                return mock.mock_open(read_data="systemd\n")()
            if path == "/proc/77/environ":
                return mock.mock_open(read_data=b"A=1\0MANGOHUD_CONFIGFILE=/tmp/mangohud.X\0")()
            raise OSError(path)
        with mock.patch.object(self.m.os, "listdir", side_effect=listdir), \
             mock.patch("builtins.open", side_effect=fake_open), \
             mock.patch.object(self.m.glob, "glob", return_value=[]):
            self.assertEqual(self.m._find_config(), "/tmp/mangohud.X")
            for _ in range(5):
                self.assertEqual(self.m._find_config(), "/tmp/mangohud.X")
            self.assertEqual(len(scans), 1, "one scan while the same mangoapp runs")
            alive["v"] = False
            self.assertIsNone(self.m._find_config())
            self.assertEqual(len(scans), 2, "scanned again once it exited")


if __name__ == "__main__":
    unittest.main()
