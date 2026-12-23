"""Findings 70166-1 and 70166-2 (lane 71531): the backup.py on main must be the one the Zenbook runs.

70166-1: main held lane 3149's Phase 1 file, whose README told Rem to copy it over the Zenbook's
Phase 4a file; that file has no friend prune, so a friend's fresh lb-u- copy stayed on OneDrive
until the 60-day age prune. 70166-2: the Zenbook's sqld file still holds the frozen pre-cutover core
copy (seven core tables, until lane 1909 drops it), and a TELEMETRY_ROWS naming none of them failed
that copy every night ("unclassified table(s)"). The source lane's tests/test_70166.py was gone when
lane 71531 ran; these are the known answers its QUEUE lines describe.

Runs the real script as a subprocess with test_backup_run.py's fake Turso and fake rclone; no store,
no OneDrive, no network beyond 127.0.0.1. LAZYBOY_OWNER_UID is set so the Phase 1 file runs too.
Run: python3 -m unittest discover -s ops/zenbook-backup -p 'test_lane71531_*.py'
"""
import gzip, os, sqlite3, unittest

import test_backup_run as tr
from test_backup import schema

CORE_TABLES = ["contexts", "meta", "playlist_tracks", "playlists", "plays", "saved_tracks", "tracks"]


class Lane71531(unittest.TestCase):
    setUp = tr.BackupTest.setUp
    tearDown = tr.BackupTest.tearDown
    run_backup = tr.BackupTest.run_backup
    uploaded = tr.BackupTest.uploaded
    plant = tr.BackupTest.plant

    def backup_env(self):
        return {**tr.BackupTest.backup_env(self), "LAZYBOY_OWNER_UID": tr.ADMIN, "LAZYBOY_BACKUP_RETRY_WAITS": "0,0"}

    def test_u2_zenbook_file_holding_the_frozen_core_copy_still_ships(self):
        # The Zenbook file as db.ts makes it (TELEMETRY_SCHEMA, the user_id migrations) plus the
        # frozen core copy (CORE_SCHEMA), with a row of Rem's and one of a friend's.
        tele = os.path.join(self.home, "lazyboy-sqld/data/dbs/default/data")
        os.remove(tele)
        c = sqlite3.connect(tele)
        c.executescript(schema("TELEMETRY_SCHEMA"))
        c.executescript("ALTER TABLE api_log ADD COLUMN source TEXT;"
                        "ALTER TABLE api_log ADD COLUMN user_id TEXT;"
                        "ALTER TABLE client_metrics ADD COLUMN user_id TEXT;")
        c.executescript(schema("CORE_SCHEMA"))
        for uid in (tr.ADMIN, tr.FRIEND):
            c.execute("INSERT INTO api_log (ts, method, path, status, user_id) VALUES (1, 'GET', ?, 200, ?)",
                      ("/v1/me/player/" + uid, uid))
        c.execute("INSERT INTO plays (track_id, played_at) VALUES ('frozen-t1', '2026-10-15T10:00:00.000Z')")
        c.executemany("INSERT INTO meta VALUES (?, ?)", [("owner_uid", tr.ADMIN), ("spotify_tokens", "frozen-secret")])
        c.commit()
        c.close()
        self.assertEqual(sorted(t for t in CORE_TABLES if tr.rows(tele, "SELECT 1 FROM sqlite_master WHERE name = '%s'" % t)),
                         CORE_TABLES)
        self.assertEqual(self.run_backup(), 0, self.log)
        self.assertNotIn("zenbook RuntimeError", self.log)
        raw = self.uploaded("lazyboy-db")
        self.assertIsNotNone(raw, self.log)
        self.assertEqual(tr.rows(raw, "SELECT track_id FROM plays"), [("frozen-t1",)])
        self.assertEqual(tr.rows(raw, "SELECT user_id FROM api_log"), [(tr.ADMIN,)])
        self.assertEqual(tr.rows(raw, "SELECT key FROM meta"), [("owner_uid",)])
        with open(raw, "rb") as f:
            data = f.read()
        self.assertNotIn(tr.FRIEND.encode(), data)
        self.assertNotIn(b"frozen-secret", data)

    def test_u4_main_prunes_planted_friend_copies(self):
        # setUp planted one fresh friend's copy on the Zenbook and one on OneDrive; add one in each
        # remote and in the snapshots folder, an hour old, far inside every age prune.
        local = os.path.join(self.home, "lazyboy-backup")
        remote = os.path.join(self.remote, "onedrive-backup")
        planted = [self.old_local, self.old_remote,
                   self.plant(os.path.join(local, "snapshots", tr.FRIEND_DB + "-20261217-0940.db.gz"), 0.04),
                   self.plant(os.path.join(remote, "lazyboy-db", tr.FRIEND_DB + "-20261217-0940.db.gz"), 0.04),
                   self.plant(os.path.join(remote, "lazyboy-backstop", tr.FRIEND_DB, "backstop-20261217-0940.db.gz"), 0.04)]
        for p in planted:
            with gzip.open(p) as f:
                self.assertEqual(f.read(), b"FRIEND-only" if p in (self.old_local, self.old_remote) else b"x")
        rc = self.run_backup()
        self.assertEqual([p for p in planted if os.path.exists(p)], [], self.log)
        self.assertIn("prune friends: ", self.log)
        self.assertEqual(rc, 0, self.log)
        self.assertIn("check ok", self.log)


if __name__ == "__main__":
    unittest.main()
