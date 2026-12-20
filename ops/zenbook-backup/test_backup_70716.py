"""Lane 70716's hand-mutant gaps in backup.py after 42617bc9: what the other three test files do not hold.

Synthetic SQLite files only, built with test_backup.py's helpers; rclone is a stub on PATH that also
records its arguments, and Turso is stubbed at urllib.request.urlopen, so nothing leaves the machine.
Run: python3 -m unittest discover -s ops/zenbook-backup
"""
import json, os, sqlite3, stat, sys, unittest
from unittest import mock

import backup
import test_backup as tb
from test_backup import REM, core_db, rows
from test_backup_70212 import FakeResponse


class Base(unittest.TestCase):
    setUp = tb.Filter.setUp
    tearDown = tb.Filter.tearDown
    raw = tb.Filter.raw
    shipped = tb.Filter.shipped

    def rclone_stub(self, copy_rc=0):
        """Replace setUp's rclone with one that appends its arguments to rclone.args (one JSON list a
        line) and, for copy, uploads as before or exits `copy_rc`. lsf names one copy inside the
        retention, so prune's delete runs (lane 71803, finding 71802-2)."""
        self.args = os.path.join(self.tmp.name, "rclone.args")
        rclone = os.path.join(self.tmp.name, "bin", "rclone")
        with open(rclone, "w") as f:
            f.write('#!/bin/sh\n%s -c \'import json,sys; print(json.dumps(sys.argv[1:]))\' "$@" >> "%s"\n'
                    '[ "$1" = lsf ] && { echo fresh.db.gz; exit 0; }\n'
                    '[ "$1" = copy ] || exit 2\n[ %d = 0 ] || { echo upload refused >&2; exit %d; }\n'
                    'cp "$2" "%s/"\n' % (os.path.realpath(sys.executable), self.args,
                                         copy_rc, copy_rc, self.remote))
        os.chmod(rclone, os.stat(rclone).st_mode | stat.S_IXUSR)

    def rclone_calls(self):
        with open(self.args) as f:
            return [json.loads(l) for l in f]


class Tokens(Base):
    def test_every_spotify_tokens_key_is_stripped(self):
        # X15: STRIP's LIKE 'spotify_tokens%' also holds db.ts's dev key, spotify_tokens_dev, which
        # local dev writes into the same database as prod (db.ts SPOTIFY_TOKENS_KEY).
        raw = self.raw("lazyboy.db")
        core_db(raw, REM)
        c = sqlite3.connect(raw)
        c.executemany("INSERT INTO meta VALUES (?, ?)", [("spotify_tokens_dev", "dev secret"),
                                                         ("lock:spotify_refresh", "1")])
        c.commit()
        c.close()
        gz, stripped, _ = backup.strip_and_ship(raw, "remote:x", tb.keep(backup.CORE_ROWS, own_db=True))
        out, data = self.shipped(gz)
        self.assertEqual(stripped, 4)
        self.assertEqual(rows(out, "meta", "key LIKE 'spotify_tokens%' OR key LIKE 'lock:%'"), [])
        self.assertNotIn(b"dev secret", data)


class Upload(Base):
    def test_a_refused_upload_fails_the_copy(self):
        # X19: rclone copy's exit code is the only sign the copy never reached OneDrive.
        self.rclone_stub(copy_rc=1)
        raw = self.raw("zenbook.db")
        tb.telemetry_db(raw)
        with self.assertRaisesRegex(RuntimeError, "rclone upload refused"):
            backup.strip_and_ship(raw, "remote:x", tb.keep(backup.TELEMETRY_ROWS))
        self.assertEqual(os.listdir(self.remote), [])

    def test_control_an_accepted_upload_returns(self):
        self.rclone_stub(copy_rc=0)
        raw = self.raw("zenbook.db")
        tb.telemetry_db(raw)
        gz, _, _ = backup.strip_and_ship(raw, "remote:x", tb.keep(backup.TELEMETRY_ROWS))
        self.assertEqual(self.rclone_calls(), [["copy", gz, "remote:x", "--retries", "3"]])


class Retention(Base):
    def test_prune_deletes_remote_copies_past_its_own_retention(self):
        # X06: the remote's --min-age is the job's retention, not the 14-day local one.
        self.rclone_stub()
        with mock.patch.object(backup, "HOME", self.tmp.name):
            backup.prune("x", self.raw("snapshots"), "remote:y", 45)
        self.assertEqual(self.rclone_calls(), [["lsf", "--files-only", "--max-age", "45d", "remote:y"],
                                               ["delete", "remote:y", "--min-age", "45d"]])

    def test_main_prunes_each_remote_at_its_listed_retention(self):
        # X28, X31: every job prunes its own remote; ADMIN_KEEP and APP_KEEP give the two Turso
        # databases' retention (the admin's database is named by his users row, mocked here).
        self.rclone_stub()
        with mock.patch.object(backup, "HOME", self.tmp.name), \
                mock.patch.dict(os.environ, {"LAZYBOY_TURSO_URL": "https://stub.invalid", "LAZYBOY_TURSO_RO_TOKEN": "stub",
                                             "LAZYBOY_APP_URL": "https://stub.invalid", "LAZYBOY_APP_RO_TOKEN": "stub"}), \
                mock.patch.object(backup, "admin_identity", lambda: (REM, "lazyboy")), \
                mock.patch.object(backup, "prune_friends", lambda: None), \
                mock.patch.object(backup, "check_no_friend_files", lambda: True), \
                mock.patch.object(backup, "turso", lambda *a, **k: "fine"), \
                mock.patch.object(backup, "sqlite_file", lambda *a, **k: "fine"):
            with self.assertRaises(SystemExit) as cm:
                backup.main()
        self.assertEqual(cm.exception.code, 0)
        deletes = [c for c in self.rclone_calls() if c[0] == "delete"]
        self.assertEqual(deletes, [["delete", "onedrive-backup:lazyboy-turso/lazyboy", "--min-age", "60d"],
                                   ["delete", "onedrive-backup:lazyboy-turso/lazyboy-app", "--min-age", "60d"],
                                   ["delete", "onedrive-backup:lazyboy-db", "--min-age", "60d"],
                                   ["delete", "onedrive-backup:lazyboy-backstop", "--min-age", "60d"]])


class TursoCounts(unittest.TestCase):
    def test_each_count_is_its_tables_as_an_int(self):
        # X23, X24: turso_counts is stubbed in every turso() case, so its pairing of names with
        # counts and the int() are held nowhere.
        answers = [
            {"results": [{"type": "ok", "response": {"type": "execute", "result": {"rows": [
                [{"type": "text", "value": "plays"}], [{"type": "text", "value": "tracks"}]]}}},
                {"type": "ok", "response": {"type": "close"}}]},
            {"results": [{"type": "ok", "response": {"type": "execute", "result": {"rows": [
                [{"type": "integer", "value": "7194"}]]}}},
                {"type": "ok", "response": {"type": "execute", "result": {"rows": [
                    [{"type": "integer", "value": "3"}]]}}},
                {"type": "ok", "response": {"type": "close"}}]},
        ]
        sent = []

        def fake_urlopen(req, timeout=None):
            sent.append(json.loads(req.data)["requests"])
            return FakeResponse(json.dumps(answers[len(sent) - 1]).encode())
        with mock.patch.object(backup.urllib.request, "urlopen", fake_urlopen):
            got = backup.turso_counts("https://stub.invalid", "stub")
        self.assertEqual(got, {"plays": 7194, "tracks": 3})
        self.assertEqual([s["stmt"]["sql"] for s in sent[1] if s["type"] == "execute"],
                         ['SELECT count(*) FROM "plays"', 'SELECT count(*) FROM "tracks"'])


if __name__ == "__main__":
    unittest.main()
