"""Lane 70212's hand-mutant gaps in backup.py: what test_backup.py does not hold.

Synthetic SQLite files only, built with test_backup.py's helpers; rclone is its stub on PATH, and
Turso is stubbed at turso_counts and urllib.request.urlopen, so nothing leaves the machine.
Run: python3 -m unittest discover -s ops/zenbook-backup
"""
import glob, io, json, os, sqlite3, time, unittest
from unittest import mock

import backup
import test_backup as tb
from test_backup import REM, FRIEND, core_db, rows, telemetry_db


class Base(unittest.TestCase):
    setUp = tb.Filter.setUp
    tearDown = tb.Filter.tearDown
    raw = tb.Filter.raw
    shipped = tb.Filter.shipped


def dump_of(path):
    c = sqlite3.connect(path)
    try:
        return "\n".join(c.iterdump()) + "\n"
    finally:
        c.close()


class FakeResponse(io.BytesIO):
    status = 200

    def __enter__(self):
        return self

    def __exit__(self, *a):
        self.close()


class Owner(Base):
    def test_a_core_database_whose_meta_has_no_owner_uid_row_is_never_uploaded(self):
        # B03: `if not got` is the half of the shape check that catches a database naming no owner
        # at all (core_db(None) still writes the key, with a NULL value).
        raw = self.raw("lazyboy.db")
        core_db(raw, REM)
        c = sqlite3.connect(raw)
        c.execute("DELETE FROM meta WHERE key = 'owner_uid'")
        c.commit()
        c.close()
        with self.assertRaisesRegex(RuntimeError, "owner_uid"):
            backup.strip_and_ship(raw, "remote:x", tb.keep(backup.CORE_ROWS, own_db=True))
        self.assertEqual(os.listdir(self.remote), [])


class Prune(Base):
    def test_prune_removes_wal_and_shm_sidecars(self):
        # B15: no case plants a -wal; a raw copy's WAL holds its unfiltered rows.
        d = self.raw("snapshots")
        os.makedirs(d)
        for name in ("zenbook-20261209-0940.db-wal", "zenbook-20261209-0940.db-shm", "zenbook-20261209-0940.db.gz"):
            with open(os.path.join(d, name), "wb") as f:
                f.write(b"x")
        with mock.patch.object(backup, "HOME", self.tmp.name):
            backup.prune("zenbook", d, "remote:x", 60)
        self.assertEqual(os.listdir(d), ["zenbook-20261209-0940.db.gz"])


class Main(Base):
    def run_main(self, turso_fails):
        def fake_turso(db, url, token, d, rem, keep):
            with open(os.path.join(d, "%s-20261210-0940.db" % db), "wb") as f:
                f.write(b"raw rows, friends included")
            if turso_fails:
                raise RuntimeError("counts turso vs dump")
            return "fine"
        # Phase 4a's main(): the admin from lazyboy-app's users row, the friends' prune and the
        # deletion check (test_backup_run.py runs those for real).
        with mock.patch.object(backup, "HOME", self.tmp.name), \
                mock.patch.dict(os.environ, {"LAZYBOY_TURSO_URL": "https://stub.invalid", "LAZYBOY_TURSO_RO_TOKEN": "stub",
                                             "LAZYBOY_APP_URL": "https://stub.invalid", "LAZYBOY_APP_RO_TOKEN": "stub"}), \
                mock.patch.object(backup, "admin_identity", lambda: (REM, "lazyboy")), \
                mock.patch.object(backup, "prune_friends", lambda: None), \
                mock.patch.object(backup, "check_no_friend_files", lambda: True), \
                mock.patch.object(backup, "turso", fake_turso), \
                mock.patch.object(backup, "sqlite_file", lambda *a, **k: "fine"):
            with self.assertRaises(SystemExit) as cm:
                backup.main()
        with open(os.path.join(self.tmp.name, "backup.log")) as f:
            log = f.read()
        return cm.exception.code, log

    def test_a_failed_job_leaves_no_raw_copy_and_the_run_exits_1(self):
        # B16, B17, B18: main() is untested; its cleanup, exit code and prune-every-job loop.
        code, log = self.run_main(turso_fails=True)
        self.assertEqual(code, 1)
        self.assertEqual(glob.glob(os.path.join(self.tmp.name, "turso", "lazyboy", "*.db")), [])
        self.assertIn("FINAL_FAIL lazyboy-backup turso:lazyboy RuntimeError", log)
        for name in ("turso:lazyboy", "turso:lazyboy-app", "zenbook", "backstop"):
            self.assertIn("prune %s:" % name, log)

    def test_control_every_job_ok_exits_0(self):
        code, log = self.run_main(turso_fails=False)
        self.assertEqual(code, 0)
        self.assertEqual(log.count(" ok "), 4)


class SqliteFile(Base):
    def src(self):
        os.makedirs(self.raw("snapshots"), exist_ok=True)
        src = self.raw("live.db")
        telemetry_db(src)
        return src

    def test_a_live_telemetry_file_ships_filtered(self):
        # B19, B21: sqlite_file is untested; a good file must ship with the friend's rows dropped.
        d = self.raw("snapshots")
        out = backup.sqlite_file("zenbook", self.src(), d, "remote:x", 50, tb.keep(backup.TELEMETRY_ROWS))
        # Phase 4a's log line counts the rows shipped, after the filter: Rem's and the untagged one.
        self.assertRegex(out, r"^zenbook-\d{8}-\d{4}\.db\.gz \d+KB stripped=0 dropped=3 api_log=2 ")
        gz = glob.glob(os.path.join(self.remote, "*.db.gz"))
        self.assertEqual(len(gz), 1)
        _, data = self.shipped(gz[0])
        self.assertNotIn(FRIEND.encode(), data)
        self.assertEqual(glob.glob(os.path.join(d, "*.db")), [])

    def counts_off_by(self, n):
        real = backup.local_counts
        calls = []

        def fake(path):
            got = real(path)
            calls.append(path)
            if len(calls) == 1:  # the live file
                got["api_log"] += n
            return got
        return mock.patch.object(backup, "local_counts", fake)

    def test_a_copy_short_of_the_live_file_by_more_than_slack_fails(self):
        # B20: the copy may differ from the live file by `slack` either way, not more.
        d = self.raw("snapshots")
        with self.counts_off_by(51), self.assertRaisesRegex(RuntimeError, "counts live vs copy"):
            backup.sqlite_file("zenbook", self.src(), d, "remote:x", 50, tb.keep(backup.TELEMETRY_ROWS))
        self.assertEqual(os.listdir(self.remote), [])

    def test_control_a_copy_within_slack_ships(self):
        d = self.raw("snapshots")
        with self.counts_off_by(50):
            backup.sqlite_file("zenbook", self.src(), d, "remote:x", 50, tb.keep(backup.TELEMETRY_ROWS))
        self.assertEqual(len(os.listdir(self.remote)), 1)


class Turso(Base):
    def run_turso(self, owner, dump=None, before=None, after=None):
        src = self.raw("turso-src.db")
        core_db(src, owner)
        counts = backup.local_counts(src)
        dump = dump_of(src) if dump is None else dump
        seen = []

        def fake_urlopen(req, timeout=None):
            seen.append(req.full_url)
            return FakeResponse(dump.encode())
        d = self.raw("turso")
        os.makedirs(d, exist_ok=True)
        with mock.patch.object(backup, "turso_counts", side_effect=[before or counts, after or counts]), \
                mock.patch.object(backup.urllib.request, "urlopen", fake_urlopen):
            try:
                return backup.turso("lazyboy", "https://lazyboy-stub.invalid", "stub", d, "remote:x",
                                    tb.keep(backup.CORE_ROWS, own_db=True)), counts
            finally:
                self.assertEqual(seen, ["https://lazyboy-stub.invalid/dump"])
                os.remove(src)

    def test_a_friends_database_dumped_from_turso_is_never_uploaded(self):
        # B22: main()'s job for the admin's database is the only caller passing own_db=True.
        with self.assertRaisesRegex(RuntimeError, "owner_uid"):
            self.run_turso(FRIEND)
        self.assertEqual(os.listdir(self.remote), [])

    def test_a_dump_holding_more_rows_than_either_count_fails(self):
        # B23: the dump's count must sit between the two Turso counts, above as well as below.
        src = self.raw("probe.db")
        core_db(src, REM)
        counts = backup.local_counts(src)
        os.remove(src)
        low = dict(counts, plays=0)
        with self.assertRaisesRegex(RuntimeError, "counts turso vs dump"):
            self.run_turso(REM, before=low, after=low)
        self.assertEqual(os.listdir(self.remote), [])

    def test_a_dump_holding_a_table_turso_did_not_count_fails(self):
        # B24: a table in the dump that neither count saw is an invented table.
        src = self.raw("probe.db")
        core_db(src, REM)
        counts = backup.local_counts(src)
        os.remove(src)
        less = {t: n for t, n in counts.items() if t != "contexts"}
        with self.assertRaisesRegex(RuntimeError, 'extra=\\["contexts"\\]'):
            self.run_turso(REM, before=less, after=less)
        self.assertEqual(os.listdir(self.remote), [])

    def test_control_rems_database_ships(self):
        out, counts = self.run_turso(REM)
        self.assertRegex(out, r"^lazyboy-\d{8}-\d{4}\.db\.gz \d+KB stripped=2 dropped=0 contexts=1 ")
        self.assertEqual(len(os.listdir(self.remote)), 1)

    def test_a_dump_cut_before_its_commit_never_ships(self):
        # B26 probe: with or without the COMMIT check, a cut dump fails (the check only names it).
        src = self.raw("probe.db")
        core_db(src, REM)
        full = dump_of(src)
        os.remove(src)
        cut = full[:full.rindex("COMMIT;")]
        with self.assertRaises(Exception):
            self.run_turso(REM, dump=cut)
        self.assertEqual(os.listdir(self.remote), [])


class Pipeline(unittest.TestCase):
    def test_an_error_result_raises(self):
        # B25: pipeline() must not read past a statement Turso refused.
        body = {"results": [{"type": "error", "error": {"message": "no such table"}}, {"type": "ok"}]}
        with mock.patch.object(backup.urllib.request, "urlopen",
                               lambda req, timeout=None: FakeResponse(json.dumps(body).encode())):
            with self.assertRaisesRegex(RuntimeError, "pipeline"):
                backup.pipeline("https://stub.invalid", "stub", ["SELECT 1"])

    def test_control_an_ok_result_returns_its_rows(self):
        body = {"results": [{"type": "ok", "response": {"type": "execute", "result": {"rows": [[{"value": "7"}]]}}},
                            {"type": "ok", "response": {"type": "close"}}]}
        with mock.patch.object(backup.urllib.request, "urlopen",
                               lambda req, timeout=None: FakeResponse(json.dumps(body).encode())):
            self.assertEqual(backup.pipeline("https://stub.invalid", "stub", ["SELECT 1"]), [[[{"value": "7"}]]])


if __name__ == "__main__":
    unittest.main()
