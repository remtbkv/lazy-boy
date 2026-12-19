#!/usr/bin/env python3
"""Lane 71755, finding 71737 F8: the README's only rollback restored `backup.py.pre-4a`, a script
that dumps `lazyboy-app` and the telemetry file with no row filter, so a rollback after a friend
joins would upload their rows. The README now has Rem delete that copy at door-open and roll back
from an earlier commit of the filtered file after it, and its run check names F5's log line.

    python3 -m unittest discover -s ops/zenbook-backup -p 'test_*.py'
"""
import os, re, unittest

HERE = os.path.dirname(os.path.abspath(__file__))


class ReadmeRollbackTest(unittest.TestCase):
    def setUp(self):
        with open(os.path.join(HERE, "README.md")) as f:
            self.text = f.read()

    def test_f8_door_open_deletes_the_unfiltered_rollback_copy(self):
        door = self.text.find("At door-open")
        self.assertGreater(door, -1, "the README names the door-open step")
        self.assertIn("rm ~/lazyboy-backup/backup.py.pre-4a", self.text[door:])

    def test_f8_every_restore_of_the_pre_4a_copy_is_bounded_by_the_door(self):
        for m in re.finditer(r"cp -p ~/lazyboy-backup/backup\.py\.pre-4a ~/lazyboy-backup/backup\.py", self.text):
            tail = self.text[m.end():m.end() + 160]
            self.assertIn("until the door opens", tail, "a rollback to pre-4a with no limit")

    def test_f8_the_rollback_after_door_open_uses_a_filtered_commit(self):
        door = self.text.find("At door-open")
        self.assertIn("git show <commit>:ops/zenbook-backup/backup.py", self.text[door:])

    def test_f8_the_run_check_names_the_leftover_sweep_line(self):
        self.assertIn("`raw leftovers`", self.text)
        self.assertIn("tail -11 ~/lazyboy-backup/backup.log", self.text)


if __name__ == "__main__":
    unittest.main()
