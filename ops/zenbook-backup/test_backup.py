"""Known answers for backup.py's per-user filter: a backup keeps Rem's rows and no friend's.

Synthetic SQLite files only, built here from the schema in src/lib/db.ts; no store, no dump.
rclone is a stub on PATH that copies the upload into a temp directory, so each case reads the
bytes that would have gone to OneDrive. Run: python3 -m unittest discover -s ops/zenbook-backup
"""
import gzip, os, re, sqlite3, stat, tempfile, time, unittest
from unittest import mock

import backup

HERE = os.path.dirname(os.path.abspath(__file__))
DB_TS = os.path.join(HERE, "..", "..", "src", "lib", "db.ts")
# uid-shaped, as src/lib/identity.ts's UID_RE (^[a-z2-7]{12}$) and backup.py's owner_uid() require
REM, FRIEND = "remaaaaaaaa2", "friendaaaaa3"


def schema(name):
    """A schema template literal from db.ts (CORE_SCHEMA or TELEMETRY_SCHEMA), as SQL."""
    with open(DB_TS) as f:
        m = re.search(r"const %s = `(.*?)`;" % name, f.read(), re.S)
    return m.group(1)


def user_id_tables():
    """Every table db.ts gives a user_id column, in its CREATE TABLE or a migration's ALTER."""
    with open(DB_TS) as f:
        src = f.read()
    created = {t for t, body in re.findall(r"CREATE TABLE IF NOT EXISTS (\w+) \((.*?)\);", src, re.S)
               if re.search(r"^\s*user_id\b", body, re.M)}
    return created | set(re.findall(r"ALTER TABLE (\w+) ADD COLUMN user_id\b", src))


def created_tables(src):
    """Every table a CREATE TABLE in `src` names, wherever it sits: the schema literals or a
    USER_SCHEMA step's statement."""
    return set(re.findall(r"CREATE TABLE (?:IF NOT EXISTS )?[\"`]?(\w+)", src))


def rows(path, table, where="1"):
    """Every row of `table` matching `where`, each column as SQLite's quote() of it, so a value
    that changed type or bytes compares unequal."""
    c = sqlite3.connect(path)
    try:
        cols = [r[1] for r in c.execute('PRAGMA table_info("%s")' % table)]
        sel = ", ".join('quote("%s")' % col for col in cols)
        return c.execute('SELECT %s FROM "%s" WHERE %s ORDER BY %s'
                         % (sel, table, where, ", ".join(str(i + 1) for i in range(len(cols))))).fetchall()
    finally:
        c.close()


def telemetry_db(path):
    c = sqlite3.connect(path)
    c.executescript(schema("TELEMETRY_SCHEMA"))
    c.executescript("ALTER TABLE api_log ADD COLUMN source TEXT;"
                    "ALTER TABLE api_log ADD COLUMN user_id TEXT;"
                    "ALTER TABLE client_metrics ADD COLUMN user_id TEXT;")
    for uid in (REM, FRIEND, None):
        c.execute("INSERT INTO api_log (ts, method, path, status, retry_after, source, user_id) "
                  "VALUES (?, 'GET', '/v1/me/player', 200, NULL, 'now-playing', ?)", (1760000000123, uid))
        c.execute("INSERT INTO client_metrics (ts, session, page, event, value, meta, user_id) "
                  "VALUES ('2026-10-24T12:00:00Z', 's1', '/home', 'lcp', 1234.5, ?, ?)", (b"\x00\xffblob", uid))
    for uid in (REM, FRIEND, "-"):
        c.execute("INSERT INTO cpu_meter (day, route, user_id, invocations, cpu_us, wall_ms, bytes, updated_at) "
                  "VALUES ('2026-10-24', '/api/now-playing', ?, 7, 81234, 912, 40960, 1761300000)", (uid,))
    c.execute("INSERT INTO usage_ledger VALUES ('2026-10-24', 'history-payload', 3, 47000)")
    c.execute("INSERT INTO budget_days VALUES ('2026-10-24', 'cpu', 0.25, 0.75, 4.0, 'normal', 1761300000)")
    c.commit()
    c.close()


def core_db(path, owner):
    c = sqlite3.connect(path)
    c.executescript(schema("CORE_SCHEMA"))
    c.execute("INSERT INTO tracks VALUES ('t1', 'Song', 'Artist', 'spotify:track:t1', 'Album', NULL, 201000)")
    c.execute("INSERT INTO plays (track_id, played_at) VALUES ('t1', '2026-10-24T12:00:00.000Z')")
    c.execute("INSERT INTO contexts VALUES ('spotify:playlist:p1', 'Mix', 'playlist')")
    c.execute("INSERT INTO playlists VALUES ('p1', 'Mix', ?, NULL, 1, 0)", (owner,))
    c.execute("INSERT INTO playlist_tracks VALUES ('p1', 0, 't1', '2026-10-01T00:00:00Z')")
    c.execute("INSERT INTO saved_tracks VALUES ('t1', '2026-10-02T00:00:00Z', 0)")
    c.executemany("INSERT INTO meta VALUES (?, ?)",
                  [("owner_uid", owner), ("schema_version", "1"), ("spotify_tokens", "secret"), ("lock:sync", "1")])
    c.commit()
    c.close()


def keep(rows, own_db=False, owner=REM):
    """strip_and_ship's `keep` for one of backup.py's *_ROWS, with Rem as the admin."""
    return lambda c: backup.keep_owner_rows(c, rows, owner, own_db)


class Filter(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        t = self.tmp.name
        self.remote = os.path.join(t, "remote")
        bindir = os.path.join(t, "bin")
        os.makedirs(self.remote)
        os.makedirs(bindir)
        rclone = os.path.join(bindir, "rclone")
        with open(rclone, "w") as f:
            f.write('#!/bin/sh\n[ "$1" = copy ] || exit 2\ncp "$2" "%s/"\n' % self.remote)
        os.chmod(rclone, os.stat(rclone).st_mode | stat.S_IXUSR)
        self.env = {k: os.environ.get(k) for k in ("PATH",)}
        os.environ["PATH"] = bindir + os.pathsep + os.environ["PATH"]
        # One try per upload, no wait: the retry's own cases are in test_backup_run.py.
        self.waits = mock.patch.object(backup, "RETRY_WAITS", ())
        self.waits.start()

    def tearDown(self):
        self.waits.stop()
        for k, v in self.env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        self.tmp.cleanup()

    def raw(self, name):
        return os.path.join(self.tmp.name, name)

    def shipped(self, gz):
        """The uploaded copy, decompressed beside the test's files. Returns (path, bytes)."""
        up = os.path.join(self.remote, os.path.basename(gz))
        with gzip.open(up) as f:
            data = f.read()
        out = self.raw("shipped.db")
        with open(out, "wb") as f:
            f.write(data)
        return out, data

    def test_telemetry_keeps_rems_rows_byte_identical_and_drops_a_friends(self):
        raw = self.raw("zenbook.db")
        telemetry_db(raw)
        mine = {t: rows(raw, t, "user_id = '%s' OR user_id IS NULL OR user_id = '-'" % REM)
                for t in ("api_log", "client_metrics", "cpu_meter")}
        whole = {t: rows(raw, t) for t in ("usage_ledger", "budget_days")}
        gz, stripped, dropped = backup.strip_and_ship(raw, "remote:x", keep(backup.TELEMETRY_ROWS))
        out, data = self.shipped(gz)
        self.assertEqual(dropped, 3)
        for t, want in mine.items():
            self.assertEqual(len(want), 2, t)
            self.assertEqual(rows(out, t), want, t)
            self.assertEqual(rows(out, t, "user_id = '%s'" % FRIEND), [], t)
        for t, want in whole.items():
            self.assertEqual(rows(out, t), want, t)
        # VACUUM leaves no free page holding a deleted row
        self.assertNotIn(FRIEND.encode(), data)

    def test_an_unknown_table_fails_the_copy_and_nothing_is_uploaded(self):
        for ddl in ("CREATE TABLE friend_notes (id INTEGER PRIMARY KEY, user_id TEXT, note TEXT)",
                    "CREATE TABLE app_rows (id INTEGER PRIMARY KEY, uid TEXT)",
                    "CREATE TABLE shared_cache (k TEXT PRIMARY KEY, v TEXT)"):
            with self.subTest(ddl=ddl):
                raw = self.raw("zenbook.db")
                telemetry_db(raw)
                c = sqlite3.connect(raw)
                c.execute(ddl)
                c.commit()
                c.close()
                with self.assertRaisesRegex(RuntimeError, "unclassified table"):
                    backup.strip_and_ship(raw, "remote:x", keep(backup.TELEMETRY_ROWS))
                self.assertEqual(os.listdir(self.remote), [])
                os.remove(raw)

    def test_rems_database_is_copied_whole_less_its_token_rows(self):
        raw = self.raw("lazyboy.db")
        core_db(raw, REM)
        tables = backup.tables(sqlite3.connect(raw))
        before = {t: rows(raw, t) for t in tables if t != "meta"}
        meta = rows(raw, "meta", "key NOT LIKE 'spotify_tokens%' AND key NOT LIKE 'lock:%'")
        gz, stripped, dropped = backup.strip_and_ship(raw, "remote:x", keep(backup.CORE_ROWS, own_db=True))
        out, _ = self.shipped(gz)
        self.assertEqual((stripped, dropped), (2, 0))
        for t, want in before.items():
            self.assertEqual(rows(out, t), want, t)
        self.assertEqual(rows(out, "meta"), meta)

    def test_a_friends_database_or_one_naming_no_owner_is_never_uploaded(self):
        for owner in (FRIEND, None):
            with self.subTest(owner=owner):
                raw = self.raw("lazyboy.db")
                core_db(raw, owner)
                with self.assertRaisesRegex(RuntimeError, "owner_uid"):
                    backup.strip_and_ship(raw, "remote:x", keep(backup.CORE_ROWS, own_db=True))
                self.assertEqual(os.listdir(self.remote), [])
                os.remove(raw)

    def test_no_admin_uid_fails_every_copy(self):
        # The admin's uid now comes from lazyboy-app's users row (admin_identity), not
        # LAZYBOY_OWNER_UID; a copy handed none still fails, whichever *_ROWS needs it.
        for v in (None, ""):
            for name, rows_, own_db in (("TELEMETRY_ROWS", backup.TELEMETRY_ROWS, False),
                                        ("CORE_ROWS", backup.CORE_ROWS, True)):
                with self.subTest(v=v, rows=name):
                    raw = self.raw("db.db")
                    (core_db(raw, REM) if own_db else telemetry_db(raw))
                    with self.assertRaisesRegex(RuntimeError, "not a uid"):
                        backup.strip_and_ship(raw, "remote:x", keep(rows_, own_db, owner=v))
                    self.assertEqual(os.listdir(self.remote), [])
                    os.remove(raw)

    def test_an_owner_uid_not_shaped_like_a_uid_fails_the_copy(self):
        # 70166-3: the filter compares for equality, so a padded or malformed owner deletes Rem's own
        # rows and the copy used to ship. Each must fail, in the filter and in the admin row's read;
        # Rem's exact uid ships.
        bad = ("   ", "\n", REM + "\n", " " + REM, REM + " ", "-", "rem uid", '"%s"' % REM,
               REM.upper(), REM[:-1], REM + "a", "remaaaaaaaa1")
        for v in bad:
            with self.subTest(v=v):
                raw = self.raw("zenbook.db")
                telemetry_db(raw)
                with self.assertRaisesRegex(RuntimeError, "not a uid"):
                    backup.strip_and_ship(raw, "remote:x", keep(backup.TELEMETRY_ROWS, owner=v))
                self.assertEqual(os.listdir(self.remote), [])
                os.remove(raw)
        for v in bad:
            with self.subTest(admin_row=v), \
                    mock.patch.dict(os.environ, {"LAZYBOY_APP_URL": "https://stub.invalid", "LAZYBOY_APP_RO_TOKEN": "stub"}), \
                    mock.patch.object(backup, "pipeline", lambda *a: [[[{"value": v}, {"value": "lazyboy"}]]]):
                with self.assertRaisesRegex(RuntimeError, "the admin row names uid"):
                    backup.admin_identity()
        with self.subTest("control: Rem's uid"):
            raw = self.raw("zenbook.db")
            telemetry_db(raw)
            gz, _, dropped = backup.strip_and_ship(raw, "remote:x", keep(backup.TELEMETRY_ROWS))
            out, _ = self.shipped(gz)
            self.assertEqual(dropped, 3)
            self.assertEqual(rows(out, "api_log", "user_id = '%s'" % REM)[0][-1], "'%s'" % REM)
        with self.subTest("control: Rem's admin row"), \
                mock.patch.dict(os.environ, {"LAZYBOY_APP_URL": "https://stub.invalid", "LAZYBOY_APP_RO_TOKEN": "stub"}), \
                mock.patch.object(backup, "pipeline", lambda *a: [[[{"value": REM}, {"value": "lazyboy"}]]]):
            self.assertEqual(backup.admin_identity(), (REM, "lazyboy"))

    def test_the_filter_classifies_every_table_db_ts_creates(self):
        def created(sql):
            return set(re.findall(r"CREATE TABLE IF NOT EXISTS (\w+)", sql))
        self.assertEqual(set(backup.CORE_ROWS), created(schema("CORE_SCHEMA")))
        # The Zenbook file: db.ts's telemetry tables, the frozen core copy's seven tables as None
        # (70166-2, until lane 1909 drops them) and Phase 4a's lifecycle_log (deletion.ts, by uid).
        self.assertEqual(set(backup.TELEMETRY_ROWS) - set(backup.CORE_ROWS) - {"lifecycle_log"},
                         created(schema("TELEMETRY_SCHEMA")))
        self.assertEqual({t: backup.TELEMETRY_ROWS.get(t, "missing") for t in backup.CORE_ROWS}, backup.CORE_ROWS)
        self.assertEqual({t for t, col in backup.TELEMETRY_ROWS.items() if col}, user_id_tables() | {"lifecycle_log"})
        self.assertEqual(backup.TELEMETRY_ROWS["lifecycle_log"], "uid")
        self.assertFalse(any(backup.CORE_ROWS.values()))

    def test_the_zenbook_file_with_the_frozen_core_copy_ships_whole_but_a_friends_rows(self):
        # 70166-2: the Zenbook's sqld file holds the pre-cutover core copy until lane 1909 drops it.
        raw = self.raw("zenbook.db")
        telemetry_db(raw)
        c = sqlite3.connect(raw)
        c.executescript(schema("CORE_SCHEMA"))
        c.commit()
        c.close()
        core_db(raw + ".core", REM)
        c = sqlite3.connect(raw)
        c.execute("ATTACH ? AS src", (raw + ".core",))
        for t in sorted(backup.CORE_ROWS):
            c.execute('INSERT INTO "%s" SELECT * FROM src."%s"' % (t, t))
        c.commit()
        c.execute("DETACH src")
        c.close()
        os.remove(raw + ".core")
        frozen = {t: rows(raw, t) for t in backup.CORE_ROWS if t != "meta"}
        gz, stripped, dropped = backup.strip_and_ship(raw, "remote:x", keep(backup.TELEMETRY_ROWS))
        out, data = self.shipped(gz)
        self.assertEqual((stripped, dropped), (2, 3))
        for t, want in frozen.items():
            self.assertEqual(rows(out, t), want, t)
        self.assertNotIn(FRIEND.encode(), data)

    def test_prune_removes_a_raw_copy_a_cut_off_run_left(self):
        # 70166-5: main() deletes a failed job's *.db, but a run stopped mid-copy never reaches that
        # line; the raw file holds every row before the filter. The next prune must remove it.
        d = self.raw("snapshots")
        os.makedirs(d)

        def plant(name, age_days):
            p = os.path.join(d, name)
            with open(p, "wb") as f:
                f.write(b"x")
            t = time.time() - age_days * 86400
            os.utime(p, (t, t))
        plant("zenbook-20261209-0940.db", 1)
        plant("zenbook-20261101-0940.db", 20)
        # 70201-4: every source's raw copy goes; a cut-off turso run's holds the unstripped token rows
        plant("lazyboy-20261209-0940.db", 1)
        plant("backstop-20261209-0940.db", 1)
        # control: the filtered copies follow the 14-day rule, other files are not prune's
        plant("zenbook-20261209-0940.db.gz", 1)
        plant("zenbook-20261101-0940.db.gz", 20)
        plant("notes.txt", 30)
        with mock.patch.object(backup, "HOME", self.tmp.name):
            backup.prune("zenbook", d, "remote:x", 60)
        self.assertEqual(sorted(os.listdir(d)), ["notes.txt", "zenbook-20261209-0940.db.gz"])

    def test_prune_keeps_what_is_not_a_raw_copy(self):
        # control for 70201-4: a fresh filtered copy of each source and a stray file stay
        d = self.raw("snapshots")
        os.makedirs(d)
        names = ["backstop-20261209-0940.db.gz", "lazyboy-20261209-0940.db.gz", "notes.txt",
                 "zenbook-20261209-0940.db.gz"]
        for n in names + ["zenbook-20261209-0940.db"]:
            with open(os.path.join(d, n), "wb") as f:
                f.write(b"x")
        with mock.patch.object(backup, "HOME", self.tmp.name):
            backup.prune("zenbook", d, "remote:x", 60)
        self.assertEqual(sorted(os.listdir(d)), names)

    def test_every_create_table_in_db_ts_is_named_in_backup_py(self):
        # A table added in a USER_SCHEMA step sits outside both schema literals (finding 70166-4).
        with open(DB_TS) as f:
            made = created_tables(f.read())
        self.assertTrue(made)
        self.assertEqual(sorted(made - set(backup.CORE_ROWS) - set(backup.TELEMETRY_ROWS)), [])

    def test_created_tables_finds_a_table_in_a_literal_a_step_or_bare(self):
        src = ('const CORE_SCHEMA = `\n    CREATE TABLE IF NOT EXISTS tracks (\n      id TEXT PRIMARY KEY);`;\n'
               '      await c.execute("CREATE TABLE IF NOT EXISTS shared_picks (id TEXT PRIMARY KEY)");\n'
               '      await c.execute(\'CREATE TABLE "friend_links" (uid TEXT)\');\n'
               '    CREATE INDEX IF NOT EXISTS idx_plays_played_at ON plays(played_at);\n')
        self.assertEqual(created_tables(src), {"tracks", "shared_picks", "friend_links"})

    # ── lane 71803, finding 71802-2: a failing copy keeps its last good copies ───────────────
    def test_a_copy_failing_past_the_retention_keeps_its_last_good_copies(self):
        self.assertEqual(self.run_backup(), 0, self.log)
        remote_dir = os.path.join(self.remote, "onedrive-backup/lazyboy-turso/lazyboy")
        local_dir = os.path.join(self.home, "lazyboy-backup/turso/lazyboy")
        good = sorted(os.listdir(remote_dir))
        self.assertEqual(len(good), 1, good)
        # 61 days on, with Rem's database unreachable every night since.
        self.turso.down.add("lazyboy")
        self.assertEqual(self.run_backup(LAZYBOY_BACKUP_NOW=str(time.time() + 61 * 86400)), 1, self.log)
        left_remote = sorted(os.listdir(remote_dir)) if os.path.isdir(remote_dir) else []
        left_local = sorted(n for n in os.listdir(local_dir) if n.endswith(".db.gz"))
        self.assertEqual((left_remote, len(left_local)), (good, 1), self.log)
        self.assertIn("remote kept: no copy newer than 60d", self.log)

    def test_aged_copies_still_go_once_a_copy_inside_the_retention_exists(self):
        remote = os.path.join(self.remote, "onedrive-backup/lazyboy-turso/lazyboy")
        local = os.path.join(self.home, "lazyboy-backup/turso/lazyboy")
        aged = [self.plant(os.path.join(remote, "lazyboy-20260801-0840.db.gz"), 70),
                self.plant(os.path.join(local, "lazyboy-20260801-0840.db.gz"), 70)]
        kept = [self.plant(os.path.join(remote, "lazyboy-20261201-0840.db.gz"), 18),
                self.plant(os.path.join(local, "lazyboy-20261210-0840.db.gz"), 9)]
        self.assertEqual(self.run_backup(), 0, self.log)
        self.assertEqual(([p for p in aged if os.path.exists(p)], [p for p in kept if not os.path.exists(p)]), ([], []))

    # ── lane 71803, finding 71802-3: after a restore the copy is of the database users names ──
    def test_after_a_restore_an_env_naming_the_old_database_fails_the_copy(self):
        # Rem restores `lazyboy` as `lazyboy-r1` and moves his users row; the env still names `lazyboy`.
        c = sqlite3.connect(self.files["lazyboy-app"])
        c.execute("UPDATE users SET db_name = 'lazyboy-r1' WHERE is_admin = 1")
        c.commit()
        c.close()
        self.assertEqual(self.run_backup(), 1, self.log)
        self.assertIsNone(self.uploaded("lazyboy-turso/lazyboy-r1"), "the old database shipped under the new name")
        self.assertIn("FAIL turso:lazyboy-r1", self.log)
        self.assertIn("update ~/lazyboy-backup/env", self.log)
        self.assertNotIn("lazyboy", self.turso.dumped)

    def test_the_url_check_reads_turso_hosts(self):
        sys.path.insert(0, HERE)
        import backup
        self.assertTrue(backup.url_names("https://lazyboy-r1-rem.aws-us-east-1.turso.io", "lazyboy-r1"))
        self.assertFalse(backup.url_names("https://lazyboy-rem.aws-us-east-1.turso.io", "lazyboy-r1"))
        self.assertTrue(backup.url_names("https://lazyboy-app-rem.aws-us-east-1.turso.io", "lazyboy-app"))


if __name__ == "__main__":
    unittest.main()
