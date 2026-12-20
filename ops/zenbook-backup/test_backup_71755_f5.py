#!/usr/bin/env python3
"""Lane 71755, finding 71737 F5, over test_backup_run.py's fixtures (a fake Turso, a fake rclone,
a throwaway HOME).

F5: a run killed between a dump and the filter left the unfiltered raw copy (`<name>-<stamp>.db`,
every friend's rows) or a count file (`.check`) on the Zenbook, and no later run removed it.

    python3 -m unittest discover -s ops/zenbook-backup -p 'test_*.py'
"""
import os, sqlite3, unittest

import test_backup_run as tb
from test_backup_run import ADMIN, FRIEND, rows


class Harness(unittest.TestCase):
    """test_backup_run.BackupTest's fixtures and helpers, without its tests (a subclass would run them again)."""
    setUp = tb.BackupTest.setUp
    tearDown = tb.BackupTest.tearDown
    backup_env = tb.BackupTest.backup_env
    run_backup = tb.BackupTest.run_backup
    uploaded = tb.BackupTest.uploaded
    all_names = tb.BackupTest.all_names


class RawLeftoversTest(Harness):
    def leftovers(self):
        out = []
        for sub, name in (
            ("turso/lazyboy-app", "lazyboy-app-20261018-0300.db"),
            ("turso/lazyboy", "lazyboy-20261018-0300.db.check"),
            ("snapshots", "zenbook-20261018-0300.db"),
            ("backstop", "backstop-20261018-0300.db"),
        ):
            p = os.path.join(self.home, "lazyboy-backup", sub, name)
            os.makedirs(os.path.dirname(p), exist_ok=True)
            c = sqlite3.connect(p)
            c.execute("CREATE TABLE users (uid TEXT, email TEXT)")
            c.execute("INSERT INTO users VALUES (?, 'FRIEND@example.test')", (FRIEND,))
            c.commit()
            c.close()
            out.append(p)
        return out

    def test_f5_a_killed_runs_raw_copies_are_deleted_by_the_next_run(self):
        left = self.leftovers()
        self.assertEqual(self.run_backup(), 0, self.log)
        for p in left:
            self.assertFalse(os.path.exists(p), p)
        self.assertIn("raw leftovers: 4 removed", self.log)
        backups = os.path.join(self.home, "lazyboy-backup")
        stray = [p for p in self.all_names() if p.startswith(backups) and (p.endswith(".db") or p.endswith(".check"))]
        self.assertEqual(stray, [])

    def test_f5_the_leftovers_go_even_when_every_dump_fails(self):
        left = self.leftovers()
        self.turso.down.update({"lazyboy", "lazyboy-app"})
        self.assertEqual(self.run_backup(), 1, self.log)
        for p in left:
            self.assertFalse(os.path.exists(p), p)



if __name__ == "__main__":
    unittest.main()
