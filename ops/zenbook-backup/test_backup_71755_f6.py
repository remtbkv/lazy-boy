#!/usr/bin/env python3
"""Lane 71755, finding 71737 F6, over test_backup_run.py's fixtures (a fake Turso, a fake rclone,
a throwaway HOME).

F6: with TELEMETRY_DATABASE_URL unset the log tables sit in Rem's own database, whose dump shipped
with no row filter, so friends' api_log, client_metrics and cpu_meter rows reached OneDrive.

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


class AdminDatabaseLogTablesTest(Harness):
    def add_log_tables(self, user_id=True):
        col = ", user_id TEXT" if user_id else ""
        c = sqlite3.connect(self.files["lazyboy"])
        c.execute("CREATE TABLE api_log (id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, path TEXT NOT NULL%s)" % col)
        c.execute("CREATE TABLE client_metrics (id INTEGER PRIMARY KEY, ts TEXT NOT NULL, meta TEXT%s)" % col)
        if user_id:
            c.execute("CREATE TABLE cpu_meter (day TEXT NOT NULL, route TEXT NOT NULL, user_id TEXT NOT NULL, invocations INTEGER)")
            c.execute("INSERT INTO api_log (ts, path, user_id) VALUES (1, '/me/player', ?), (2, '/playlists/FRIEND-pl', ?), (3, '/old', NULL)", (ADMIN, FRIEND))
            c.execute("INSERT INTO client_metrics (ts, meta, user_id) VALUES ('t', 'pv:a', ?), ('t', 'FRIEND-only', ?)", (ADMIN, FRIEND))
            c.execute("INSERT INTO cpu_meter VALUES ('d', '/home', ?, 1), ('d', '/FRIEND-route', ?, 2)", (ADMIN, FRIEND))
        else:
            c.execute("INSERT INTO api_log (ts, path) VALUES (1, '/me/player')")
            c.execute("INSERT INTO client_metrics (ts, meta) VALUES ('t', 'pv:a')")
        c.commit()
        c.close()

    def test_f6_rems_database_ships_only_his_and_untagged_log_rows(self):
        self.add_log_tables()
        self.assertEqual(self.run_backup(), 0, self.log)
        raw = self.uploaded("lazyboy-turso/lazyboy")
        self.assertIsNotNone(raw, self.log)
        self.assertEqual(rows(raw, "SELECT path, user_id FROM api_log ORDER BY id"), [("/me/player", ADMIN), ("/old", None)])
        self.assertEqual(rows(raw, "SELECT meta, user_id FROM client_metrics ORDER BY id"), [("pv:a", ADMIN)])
        self.assertEqual(rows(raw, "SELECT route, user_id FROM cpu_meter"), [("/home", ADMIN)])
        self.assertEqual(rows(raw, "SELECT track_id FROM plays"), [("rem-t1",)])
        with open(raw, "rb") as f:
            self.assertNotIn(b"FRIEND", f.read(), "no free page keeps a friend's row")

    def test_f6_an_untagged_log_table_in_rems_database_still_ships(self):
        # Written by a build that tagged no one, before any friend existed: his rows, kept.
        self.add_log_tables(user_id=False)
        self.assertEqual(self.run_backup(), 0, self.log)
        raw = self.uploaded("lazyboy-turso/lazyboy")
        self.assertIsNotNone(raw, self.log)
        self.assertEqual(rows(raw, "SELECT path FROM api_log"), [("/me/player",)])


if __name__ == "__main__":
    unittest.main()
