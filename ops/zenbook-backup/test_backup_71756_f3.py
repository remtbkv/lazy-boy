#!/usr/bin/env python3
"""Lane 71758 (continued by 71830), lane 71756 finding 3, over test_backup_run.py's fixtures (a fake
Turso, a fake rclone, a throwaway HOME).

F3: cpu_meter.user_id is NOT NULL and holds "-" for no user (the cron tick's rows and the
unattributed row, 71753 R0's steps, harvests and rescans counts). 71755 F6's filter of Rem's own
database (TELEMETRY_DATABASE_URL unset) deleted every row not his, so his copy lost those rows with
the friends'. They name no one: the copy keeps them, as the Zenbook telemetry copy does.

    python3 -m unittest discover -s ops/zenbook-backup -p 'test_*.py'
"""
import sqlite3, unittest

from test_backup_71755_f6 import Harness
from test_backup_run import ADMIN, FRIEND, rows


class NoUserCpuRowsTest(Harness):
    def test_f3_rems_database_keeps_the_no_user_cpu_rows(self):
        c = sqlite3.connect(self.files["lazyboy"])
        c.execute("CREATE TABLE cpu_meter (day TEXT NOT NULL, route TEXT NOT NULL, user_id TEXT NOT NULL, invocations INTEGER)")
        c.execute("INSERT INTO cpu_meter VALUES ('d', '/home', ?, 1), ('d', '/FRIEND-route', ?, 2), "
                  "('d', '/api/cron/sync', '-', 3), ('d', '(unattributed)', '-', 4)", (ADMIN, FRIEND))
        c.commit()
        c.close()
        self.assertEqual(self.run_backup(), 0, self.log)
        raw = self.uploaded("lazyboy-turso/lazyboy")
        self.assertIsNotNone(raw, self.log)
        self.assertEqual(rows(raw, "SELECT route, user_id FROM cpu_meter ORDER BY invocations"),
                         [("/home", ADMIN), ("/api/cron/sync", "-"), ("(unattributed)", "-")])
        with open(raw, "rb") as f:
            self.assertNotIn(b"FRIEND", f.read(), "no free page keeps a friend's row")


if __name__ == "__main__":
    unittest.main()
