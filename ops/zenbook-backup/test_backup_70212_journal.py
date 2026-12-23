"""Finding 70212-1: a run cut off while strip_and_ship deletes friends' rows leaves the raw
copy's rollback journal, which holds the pages as they were before the DELETE. prune must remove
that *.db-journal with the raw *.db beside it, or friends' rows outlive /privacy's days.

The cut-off is real: a child process opens a planted raw copy, runs keep_owner_rows (the first
step of strip_and_ship) and exits without commit, as a stop, OOM or reboot would. Synthetic
SQLite files only. Run: python3 -m unittest discover -s ops/zenbook-backup -p 'test_backup_70212_journal.py'
"""
import os, subprocess, sys, unittest
from unittest import mock

import backup
import test_backup as tb
from test_backup import FRIEND, telemetry_db

HERE = os.path.dirname(os.path.abspath(__file__))
CUT = """
import os, sqlite3, sys
sys.path.insert(0, sys.argv[2])
import backup
c = sqlite3.connect(sys.argv[1])
backup.keep_owner_rows(c, backup.TELEMETRY_ROWS, sys.argv[3])
os._exit(1)
"""


class CutOffStrip(unittest.TestCase):
    setUp = tb.Filter.setUp
    tearDown = tb.Filter.tearDown
    raw = tb.Filter.raw

    def cut_off_run(self, d):
        os.makedirs(d)
        raw = os.path.join(d, "zenbook-20261210-0940.db")
        telemetry_db(raw)
        r = subprocess.run([sys.executable, "-c", CUT, raw, HERE, tb.REM], capture_output=True, text=True)
        self.assertEqual(r.returncode, 1, r.stderr)
        return raw

    def test_the_cut_off_strip_leaves_friends_rows_in_a_journal(self):
        # control: the leftover journal really holds the rows the DELETE was removing
        d = self.raw("snapshots")
        raw = self.cut_off_run(d)
        with open(raw + "-journal", "rb") as f:
            self.assertIn(FRIEND.encode(), f.read())

    def test_prune_leaves_no_file_holding_a_friends_row(self):
        d = self.raw("snapshots")
        self.cut_off_run(d)
        with mock.patch.object(backup, "HOME", self.tmp.name):
            backup.prune("zenbook", d, "remote:x", 60)
        left = {}
        for name in sorted(os.listdir(d)):
            with open(os.path.join(d, name), "rb") as f:
                left[name] = FRIEND.encode() in f.read()
        self.assertEqual({n: v for n, v in left.items() if v}, {}, "files after prune: %s" % sorted(left))


if __name__ == "__main__":
    unittest.main()
