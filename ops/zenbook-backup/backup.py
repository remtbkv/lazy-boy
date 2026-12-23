#!/usr/bin/env python3
"""Nightly offsite backups of the lazyboy stores, plus the backstop recorder: Rem's rows only.

Rem's ruling of Oct 15, 2026, 6:21 PM: "Backups keep only Rem's rows", because /privacy promises a
departed friend's data is gone within five days, backups included (docs/multi-user/RULINGS.md; it
replaces PLAN.md section 12.4's four-day copies of friends). So, every night:

1. The prune runs first and unconditionally, before anything is read or dumped: every backup file
   of a database that is not the admin's is deleted at any age, here and on OneDrive. That is every
   file or directory whose name holds `lb-u-`, wherever it sits in ~/lazyboy-backup or the three
   remotes (the paths step 3 checks): a friend's database has that name by construction and the
   admin's never does, so the prune needs no store to answer. Then every unfiltered raw copy (`*.db`)
   and count file (`*.check`) an interrupted run left in the copy directories is deleted. Then each
   target's age prune as before.
2. Copies, each checked and stripped of `meta`'s `spotify_tokens%` and `lock:%` rows, then VACUUMed
   (no free page keeps a deleted row) before it is compressed and uploaded:
   - the admin's database (`users` row with is_admin = 1, so the name is read, not assumed), its
     /dump over HTTPS with a read-only token, checked with integrity_check, against count(*) per
     table taken on Turso around the dump, and its `meta.owner_uid` against the admin's uid; a
     table OWN_DB_ROWS does not name fails the copy; of the log tables it holds while
     TELEMETRY_DATABASE_URL is unset, only rows whose uid is the admin's, NULL or "-" are kept (a
     log table there without its user column is kept whole: no build that tagged a friend wrote it);
   - `lazyboy-app`, the same way, keeping only the admin's rows: `users`, `user_tokens`,
     `sync_state`, `events` and `requests` by uid, `app_meta` without lock rows and without keys
     that name another uid. A table this file does not know fails the copy (nothing unreviewed
     ships);
   - the Zenbook's sqld file (telemetry, plus the frozen pre-cutover core copy until lane 1909
     drops it), with SQLite's online backup API, keeping only rows whose user column (TELEMETRY_ROWS)
     is the admin's uid, NULL or cpu_meter's "-"; a table TELEMETRY_ROWS does not name, or a named
     user column the table lacks (`api_log` and `client_metrics` must carry `user_id`), fails the copy;
   - ~/lazyboy-recorder/backstop.db, the only copy of the recorder's plays (Rem's own token);
     a table BACKSTOP_ROWS does not name fails the copy.
   Friends' databases are never dumped. A copy that fails a check is logged and NOT uploaded; the
   other targets still run.
3. The deletion check: no file here or on OneDrive names a database that is not the admin's
   (`lb-u-`), which is what the deletion job's day-five check reads (PLAN.md section 12.3 step 4).

A failed upload is tried again, the same file to the same place, after RETRY_WAITS (3 tries over
45 minutes; Nov 13, 2026: OneDrive answered every 04:40 upload with 401 and the night was lost), so a
target that succeeded is never redone and no second snapshot is made. Each copy that still fails,
and a failed admin read or check, logs one line `FINAL_FAIL lazyboy-backup <target> <reason>`.
Exit 1 if any copy or the check failed. Known answers: the test_*.py files beside this file
(test_backup_run.py runs the whole script; test_backup.py and the others call its functions).
Env (the systemd unit's EnvironmentFile): LAZYBOY_TURSO_URL and LAZYBOY_TURSO_RO_TOKEN for the
admin's database, LAZYBOY_APP_URL and LAZYBOY_APP_RO_TOKEN for `lazyboy-app`. Nothing on the
Zenbook sets the two knobs below; LAZYBOY_BACKUP_REMOTE=<a name rclone does not have> is the fault
injection (every upload fails, nothing on OneDrive is touched; README.md).
"""
import glob, gzip, json, os, re, shutil, sqlite3, subprocess, time, urllib.parse, urllib.request

HOME = os.path.expanduser("~/lazyboy-backup")
KEEP_LOCAL_DAYS = 14
REMOTE = os.environ.get("LAZYBOY_BACKUP_REMOTE", "onedrive-backup")
# Seconds between the tries of one upload: len + 1 tries.
RETRY_WAITS = tuple(int(w) for w in os.environ.get("LAZYBOY_BACKUP_RETRY_WAITS", "900,1800").split(","))
TURSO_ROOT, TURSO_REMOTE = os.path.join(HOME, "turso"), REMOTE + ":lazyboy-turso"
# Remote retention in days. Every copy holds only the admin's rows, so each keeps the admin's 60
# (PLAN 12.4's four days existed to age friends' rows out, and no copy holds one now).
ADMIN_KEEP = 60
APP_DB, APP_KEEP = "lazyboy-app", 60
ZENBOOK_SRC = os.path.expanduser("~/lazyboy-sqld/data/dbs/default/data")
ZENBOOK_REMOTE, ZENBOOK_KEEP = REMOTE + ":lazyboy-db", 60
BACKSTOP_SRC = os.path.expanduser("~/lazyboy-recorder/backstop.db")
BACKSTOP_REMOTE, BACKSTOP_KEEP = REMOTE + ":lazyboy-backstop", 60
STRIP = "DELETE FROM meta WHERE key LIKE 'spotify_tokens%' OR key LIKE 'lock:%'"
FRIEND_DB = "lb-u-"  # every friend's database is lb-u-<uid> (invite.mjs, deletion.ts)
# src/lib/identity.ts's UID_RE. fullmatch, since Python's `$` also matches before a trailing newline.
UID_RE = re.compile(r"[a-z2-7]{12}")
# The app database's tables (src/lib/app-schema.ts) and the column that names whose row it is.
APP_TABLES = {"users": "uid", "user_tokens": "uid", "sync_state": "uid", "events": "uid", "requests": "uid", "app_meta": None}
# The friend tables (docs/FRIENDS.md §7): every row names two people, or one person's choice about
# others, so the copy keeps none of them, Rem's included.
APP_DROP_ALL = ("friend_codes", "friend_links", "friend_prefs", "friend_queue", "friend_reads")
# Whose rows each other copy holds: every table, by name, mapped to its user column, or to None when
# it has none. A copy keeps the rows whose column is the admin's uid or names no user (NULL, or
# cpu_meter's "-"); a table not named here fails the copy, so a new per-user table cannot pass a
# friend's rows, and a named user column the table lacks fails it too. From src/lib/db.ts
# (test_backup.py re-reads it): core data is a database per user, so the core tables have no user
# column and the copy must be the admin's own database (meta.owner_uid); the telemetry tables carry
# user_id where a row belongs to someone.
CORE_ROWS = {t: None for t in ("contexts", "meta", "playlist_tracks", "playlists", "plays",
                                "saved_tracks", "tracks")}
# The Zenbook's sqld file also holds the frozen pre-cutover core copy until lane 1909 drops it
# (docs/STORE_MIGRATION.md), Rem's alone: its seven tables are named here as None. lifecycle_log is
# the deletion job's record in the telemetry store (Phase 4a's src/lib/deletion.ts), by `uid`.
# budget_db_days is the budget's daily reading per database (lane 71767, 71738 row 6), by `user_id`
# (NULL for lazyboy-app's own row).
TELEMETRY_ROWS = {"api_log": "user_id", "client_metrics": "user_id", "cpu_meter": "user_id",
                  "usage_ledger": None, "budget_days": None, "lifecycle_log": "uid",
                  "budget_db_days": "user_id",
                  **{t: None for t in ("contexts", "meta", "playlist_tracks", "playlists", "plays",
                                       "saved_tracks", "tracks")}}
# The recorder polls with one token chain, Rem's (quota-forensic/BRIDGE.md, "The recorder owns").
BACKSTOP_ROWS = {"plays": None}
NO_USER = "-"
# The admin's own database also holds the log tables while TELEMETRY_DATABASE_URL is unset (db.ts's
# getTelemetryClient and telemetry-lifecycle.ts fall back to it), friends' rows included (lane 71737
# F6): they are filtered as in the telemetry copy, and one without its user column ships whole.
OWN_DB_LOG_TABLES = ("api_log", "budget_db_days", "client_metrics", "cpu_meter", "lifecycle_log")
OWN_DB_ROWS = {**CORE_ROWS, "usage_ledger": None, "budget_days": None,
               **{t: TELEMETRY_ROWS[t] for t in OWN_DB_LOG_TABLES}}


def now():
    """The time the age prunes, file names and log read: LAZYBOY_BACKUP_NOW (epoch seconds) when set,
    so the two-user rehearsal can run a night days ahead (tests/rehearsal/); the real clock otherwise.
    Nothing sets it on the Zenbook, and rclone there keeps its own clock."""
    v = os.environ.get("LAZYBOY_BACKUP_NOW")
    return float(v) if v else time.time()


def mask(msg):
    """Credentials out of a log line: the value of any *TOKEN*/*SECRET*/*KEY*/*PASSWORD* variable,
    URL parameters such as OneDrive's tempauth=, and Bearer/Basic headers."""
    for k, v in os.environ.items():
        if re.search(r"TOKEN|SECRET|KEY|PASSWORD", k) and len(v) >= 8:
            msg = msg.replace(v, "***")
    msg = re.sub(r"(?i)\b(tempauth|access_token|refresh_token|token|sig|signature|key|password)=[^&\s\"']+", r"\1=***", msg)
    return re.sub(r"(?i)\b(bearer|basic) [^\s\"']+", r"\1 ***", msg)


def log(msg):
    line = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now())) + " " + mask(msg)
    print(line, flush=True)
    with open(os.path.join(HOME, "backup.log"), "a") as f:
        f.write(line + "\n")


def rclone(*args):
    return subprocess.run(["rclone", *args], capture_output=True, text=True)


def not_found(r):
    return r.returncode == 3 and "directory not found" in r.stderr


def prune_friends():
    """Every backup of a friend's database, deleted at any age, here and on OneDrive: each file or
    directory whose name holds `lb-u-`, anywhere under ~/lazyboy-backup and the three remotes, the
    same paths the deletion check looks for. A database that is not the admin's is a friend's
    `lb-u-<uid>` by construction (invite.mjs creates them, and the deletion job refuses any other
    name), so this needs nothing read first: it runs even when no store answers. Any other name
    (Rem's, under a name a restore gave it) is left alone."""
    gone, failed = [], []
    for dp, ds, fs in os.walk(HOME):
        for n in [d for d in ds if FRIEND_DB in d]:
            ds.remove(n)  # gone with its directory; not walked
            try:
                shutil.rmtree(os.path.join(dp, n))
                gone.append("local:" + os.path.relpath(os.path.join(dp, n), HOME))
            except OSError as e:
                failed.append("rm %s %s" % (n, e))
        for n in fs:
            if FRIEND_DB in n:
                try:
                    os.remove(os.path.join(dp, n))
                    gone.append("local:" + os.path.relpath(os.path.join(dp, n), HOME))
                except OSError as e:
                    failed.append("rm %s %s" % (n, e))
    for rem in (TURSO_REMOTE, ZENBOOK_REMOTE, BACKSTOP_REMOTE):
        r = rclone("lsf", "-R", rem)
        if r.returncode != 0:
            if not not_found(r):
                failed.append("lsf %s rc=%d %s" % (rem, r.returncode, r.stderr.strip()[:200]))
            continue
        # The outermost entries naming a friend, shallowest first: a directory takes what is in it.
        picked = []
        for e in sorted(r.stdout.split(), key=lambda x: x.rstrip("/").count("/")):
            if FRIEND_DB in e.rstrip("/").rsplit("/", 1)[-1] and not any(e.startswith(p) for p in picked if p.endswith("/")):
                picked.append(e)
        for e in picked:
            target = "%s/%s" % (rem, e.rstrip("/"))
            p = rclone("purge" if e.endswith("/") else "deletefile", target)
            if p.returncode == 0:
                gone.append("remote:" + target.split(":", 1)[1])
            else:
                failed.append("%s rc=%d %s" % (target, p.returncode, p.stderr.strip()[:200]))
    log("prune friends: %d removed%s%s" % (len(gone), (" (" + ", ".join(gone) + ")") if gone else "",
                                            (" FAILED " + "; ".join(failed)) if failed else ""))


def drop_raw_leftovers():
    """Delete every unfiltered raw copy (`*.db`) and count check file (`*.check`) an earlier run left
    in the copy directories (lane 71737 F5). A run killed between a dump and the filter's
    `os.remove(raw)` leaves one; the per-copy cleanup in main() runs only on an exception in the
    same process, and the age prune removes only `*.db.gz`. A raw copy of `lazyboy-app` or of the
    telemetry file holds every friend's rows."""
    dirs = [os.path.join(TURSO_ROOT, n) for n in (os.listdir(TURSO_ROOT) if os.path.isdir(TURSO_ROOT) else [])]
    dirs += [os.path.join(HOME, "snapshots"), os.path.join(HOME, "backstop")]
    gone = []
    for d in dirs:
        for p in glob.glob(os.path.join(d, "*.db")) + glob.glob(os.path.join(d, "*.check")):
            os.remove(p)
            gone.append(os.path.basename(p))
    log("raw leftovers: %d removed%s" % (len(gone), (" (" + ", ".join(sorted(gone)) + ")") if gone else ""))


def prune(name, local_dir, remote, keep_days):
    os.makedirs(local_dir, exist_ok=True)
    cutoff, gone = now() - KEEP_LOCAL_DAYS * 86400, 0
    # Age alone would delete the last good copies of a target whose copy has failed for the whole
    # retention (lane 71802 finding 2): aged copies go only while a copy inside the retention exists.
    copies = glob.glob(os.path.join(local_dir, "*.db.gz"))
    fresh = any(os.path.getmtime(p) >= cutoff for p in copies)
    for p in copies:
        if fresh and os.path.getmtime(p) < cutoff:
            os.remove(p)
            gone += 1
    # sqlite leaves -wal/-shm beside a WAL-mode copy opened read-only; none should survive a run.
    # A *.db here is a raw copy, unfiltered, that a run stopped mid-copy left (main()'s cleanup never
    # ran), and a *.check the shipped copy's count left the same way; prune runs before any copy, so
    # none is live. A *.db-journal is the rollback journal of a strip stopped before its commit: it
    # holds the pages as they were before the DELETE, friends' rows included.
    for p in (glob.glob(os.path.join(local_dir, "*.db")) + glob.glob(os.path.join(local_dir, "*.db-wal"))
              + glob.glob(os.path.join(local_dir, "*.db-shm"))
              + glob.glob(os.path.join(local_dir, "*.db-journal"))
              + glob.glob(os.path.join(local_dir, "*.check"))):
        os.remove(p)
        gone += 1
    held = "" if fresh or not copies else " (local kept: no copy newer than %dd)" % KEEP_LOCAL_DAYS
    r = rclone("lsf", "--files-only", "--max-age", "%dd" % keep_days, remote)
    if r.returncode != 0 or not r.stdout.strip():
        log("prune %s: %d local file(s) removed%s, remote kept: no copy newer than %dd (lsf rc=%d) %s"
            % (name, gone, held, keep_days, r.returncode, r.stderr.strip()[:200]))
        return
    r = rclone("delete", remote, "--min-age", "%dd" % keep_days)
    log("prune %s: %d local file(s) removed%s, remote --min-age %dd rc=%d %s"
        % (name, gone, held, keep_days, r.returncode, r.stderr.strip()[:200]))


def tables(conn):
    return [r[0] for r in conn.execute(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")]


def columns(conn, table):
    return [r[1] for r in conn.execute('PRAGMA table_info("%s")' % table)]


def local_counts(path):
    c = sqlite3.connect("file:" + path + "?mode=ro", uri=True)
    try:
        return {t: c.execute('SELECT count(*) FROM "%s"' % t).fetchone()[0] for t in tables(c)}
    finally:
        c.close()


def keep_admin_app_rows(c, admin_uid):
    """The `lazyboy-app` copy: only the admin's rows. Unknown tables fail the copy. Returns the rows
    deleted as other users' (lock rows not counted)."""
    unknown = [t for t in tables(c) if t not in APP_TABLES and t not in APP_DROP_ALL]
    if unknown:
        raise RuntimeError("unreviewed app table(s) %s: add each to APP_TABLES with its uid column" % ",".join(unknown))
    gone = 0
    for t in APP_DROP_ALL:
        if t in tables(c):
            gone += c.execute('DELETE FROM "%s"' % t).rowcount
    for t, col in APP_TABLES.items():
        if col and t in tables(c):
            gone += c.execute('DELETE FROM "%s" WHERE "%s" IS NULL OR "%s" <> ?' % (t, col, col), (admin_uid,)).rowcount
    if "app_meta" in tables(c):
        c.execute("DELETE FROM app_meta WHERE key LIKE 'lock:%'")
        other = [k for (k,) in c.execute("SELECT key FROM app_meta")
                 if any(UID_RE.fullmatch(part) and part != admin_uid for part in k.split(":"))]
        c.executemany("DELETE FROM app_meta WHERE key = ?", [(k,) for k in other])
        gone += len(other)
    n = c.execute("SELECT count(*), sum(is_admin = 1) FROM users").fetchone()
    if n != (1, 1):
        raise RuntimeError("app copy: users holds %r after the filter, not the admin alone" % (n,))
    return gone


def keep_owner_rows(c, rows, owner, own_db=False):
    """Delete every row that is not the admin's (see CORE_ROWS). `rows`: CORE_ROWS, TELEMETRY_ROWS or
    BACKSTOP_ROWS. `owner`: the admin's uid, None only where no table has a user column and the
    copy is not `own_db`. `own_db`: the copy is a user's whole database, which must name the admin in
    meta.owner_uid. Returns the rows deleted."""
    unknown = sorted(set(tables(c)) - set(rows))
    if unknown:
        raise RuntimeError("unclassified table(s) %s: name each in backup.py's *_ROWS" % json.dumps(unknown))
    if own_db or any(rows.values()):
        # A padded or malformed value matches none of the admin's rows, so the filter would delete them all.
        if not isinstance(owner, str) or not UID_RE.fullmatch(owner):
            raise RuntimeError("the admin's uid %r is not a uid (%s): no copy can tell Rem's rows from a "
                               "friend's" % (owner, UID_RE.pattern))
    if own_db:
        got = c.execute("SELECT value FROM meta WHERE key = 'owner_uid'").fetchone() if "meta" in tables(c) else None
        if not got or got[0] != owner:
            raise RuntimeError("meta.owner_uid is not the admin's uid: not Rem's database")
    gone = 0
    for t, col in sorted(rows.items()):
        if col and t in tables(c):
            if col not in columns(c, t):
                if own_db and t in OWN_DB_LOG_TABLES:
                    continue  # lane 71737 F6: written by a build that tagged no one, before any friend
                raise RuntimeError("%s has no %s: friends' rows cannot be told apart" % (t, col))
            gone += c.execute('DELETE FROM "%s" WHERE "%s" IS NOT NULL AND "%s" NOT IN (?, ?)'
                              % (t, col, col), (owner, NO_USER)).rowcount
    return gone


def strip_and_ship(raw, remote, keep):
    """Keep only what `keep` allows (it returns the other users' rows it deleted), delete token/lock
    rows, VACUUM, gzip, upload. Returns the .gz path, the token/lock rows deleted and the other
    users' rows deleted."""
    c = sqlite3.connect(raw)
    try:
        dropped = keep(c)
        n = c.execute(STRIP).rowcount if "meta" in tables(c) else 0
        c.commit()
        c.execute("PRAGMA journal_mode=DELETE")
        c.execute("VACUUM")
    finally:
        c.close()
    gz = raw + ".gz"
    with open(raw, "rb") as f_in, gzip.open(gz, "wb", compresslevel=6) as f_out:
        shutil.copyfileobj(f_in, f_out)
    os.remove(raw)
    for tries, wait in enumerate(RETRY_WAITS + (None,), 1):
        up = rclone("copy", gz, remote, "--retries", "3")
        if up.returncode == 0:
            return gz, n, dropped
        why = "rclone " + up.stderr.strip()[:200]
        if wait is None:
            raise RuntimeError("%s (try %d of %d)" % (why, tries, tries))
        log("retry upload %s -> %s: try %d of %d failed, next in %ds: %s"
            % (os.path.basename(gz), remote, tries, len(RETRY_WAITS) + 1, wait, why))
        time.sleep(wait)


def integrity(raw):
    c = sqlite3.connect(raw)
    try:
        return c.execute("PRAGMA integrity_check").fetchone()[0]
    finally:
        c.close()


def sqlite_file(name, src, local_dir, remote, slack, keep):
    """Online-backup copy of a live SQLite file. `slack`: rows the live file may gain or lose
    while the copy runs (it keeps taking writes)."""
    raw = os.path.join(local_dir, "%s-%s.db" % (name, time.strftime("%Y%m%d-%H%M", time.gmtime(now()))))
    s = sqlite3.connect("file:" + src + "?mode=ro", uri=True)
    d = sqlite3.connect(raw)
    with d:
        s.backup(d)
    d.execute("PRAGMA journal_mode=DELETE")
    d.close()
    s.close()
    v = integrity(raw)
    if v != "ok":
        raise RuntimeError("integrity_check " + str(v))
    live, copy = local_counts(src), local_counts(raw)
    off = {t: (live[t], copy.get(t)) for t in live if copy.get(t) is None or abs(copy[t] - live[t]) > slack}
    if off:
        raise RuntimeError("counts live vs copy " + json.dumps(off))
    gz, n, dropped = strip_and_ship(raw, remote, keep)
    return "%s %dKB stripped=%d dropped=%d %s" % (os.path.basename(gz), os.path.getsize(gz) // 1024, n, dropped,
                                                  " ".join("%s=%d" % kv for kv in sorted(local_counts_gz(gz).items())))


def local_counts_gz(gz):
    """Row counts of what was shipped, after the filter: the log line says what the copy holds."""
    raw = gz[:-3] + ".check"
    with gzip.open(gz) as f_in, open(raw, "wb") as f_out:
        shutil.copyfileobj(f_in, f_out)
    try:
        return local_counts(raw)
    finally:
        os.remove(raw)


def turso_counts(url, token):
    """count(*) per table on Turso, one pipeline request."""
    names = pipeline(url, token, ["SELECT name FROM sqlite_master WHERE type='table' "
                                  "AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_litestream%' ORDER BY name"])[0]
    ts = [r[0]["value"] for r in names]
    res = pipeline(url, token, ['SELECT count(*) FROM "%s"' % t for t in ts])
    return {t: int(r[0][0]["value"]) for t, r in zip(ts, res)}


def pipeline(url, token, sqls):
    body = {"requests": [{"type": "execute", "stmt": {"sql": s}} for s in sqls] + [{"type": "close"}]}
    req = urllib.request.Request(url + "/v2/pipeline", data=json.dumps(body).encode(), method="POST",
                                 headers={"Authorization": "Bearer " + token,
                                          "Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=60) as r:
        out = json.load(r)["results"]
    rows = []
    for o in out[:len(sqls)]:
        if o["type"] != "ok":
            raise RuntimeError("pipeline " + json.dumps(o)[:200])
        rows.append(o["response"]["result"]["rows"])
    return rows


def admin_identity():
    """The admin's uid and database name, from `lazyboy-app`'s users row (is_admin = 1)."""
    found = pipeline(os.environ["LAZYBOY_APP_URL"], os.environ["LAZYBOY_APP_RO_TOKEN"],
                     ["SELECT uid, db_name FROM users WHERE is_admin = 1"])[0]
    if len(found) != 1:
        raise RuntimeError("users holds %d admin rows, not one" % len(found))
    uid, db = found[0][0].get("value"), found[0][1].get("value")
    if not uid or not UID_RE.fullmatch(uid) or not db or db.startswith(FRIEND_DB):
        raise RuntimeError("the admin row names uid %r, database %r" % (uid, db))
    return uid, db


def url_names(url, db):
    """True when the URL is the database `db`: Turso's host is `<db>-<org>.<region>.turso.io`. The
    test server on loopback names it in the path instead (`/db/<db>`)."""
    u = urllib.parse.urlsplit(url)
    host = u.hostname or ""
    if host in ("127.0.0.1", "localhost"):
        return u.path.rstrip("/").split("/")[-1] == db
    return host.startswith(db + "-")


def turso(db, url, token, local_dir, remote, keep):
    # A restore makes a database under a new name and moves users.db_name to it (PLAN §12.5); an env
    # file still naming the old one would ship the old database under the new name (71802 finding 3).
    if not url_names(url, db):
        raise RuntimeError("the env's URL %s is not database %s: update ~/lazyboy-backup/env after a restore"
                           % (urllib.parse.urlsplit(url).hostname, db))
    before = turso_counts(url, token)
    req = urllib.request.Request(url + "/dump", headers={"Authorization": "Bearer " + token})
    with urllib.request.urlopen(req, timeout=300) as r:
        if r.status != 200:
            raise RuntimeError("dump HTTP %d" % r.status)
        dump = r.read().decode()
    if not dump.rstrip().endswith("COMMIT;"):
        raise RuntimeError("dump does not end in COMMIT; (%d bytes)" % len(dump))
    after = turso_counts(url, token)
    raw = os.path.join(local_dir, "%s-%s.db" % (db, time.strftime("%Y%m%d-%H%M", time.gmtime(now()))))
    c = sqlite3.connect(raw)
    c.executescript(dump)
    c.close()
    v = integrity(raw)
    if v != "ok":
        raise RuntimeError("integrity_check " + str(v))
    copy = local_counts(raw)
    # Turso keeps taking writes, so a table may move between the two counts; the dump's count
    # must sit between them (inclusive). Outside that range is a lost or invented row.
    off = {t: (before.get(t), copy.get(t), after[t]) for t in after
           if copy.get(t) is None or not min(before.get(t, -1), after[t]) <= copy[t] <= max(before.get(t, -1), after[t])}
    extra = sorted(set(copy) - set(after))
    if off or extra:
        raise RuntimeError("counts turso vs dump " + json.dumps(off) + " extra=" + json.dumps(extra))
    gz, n, dropped = strip_and_ship(raw, remote, keep)
    return "%s %dKB stripped=%d dropped=%d %s" % (os.path.basename(gz), os.path.getsize(gz) // 1024, n, dropped,
                                                  " ".join("%s=%d" % kv for kv in sorted(local_counts_gz(gz).items())))


def check_no_friend_files():
    """The deletion check: no backup file, here or on OneDrive, names a friend's database."""
    local = [os.path.join(dp, n) for dp, ds, fs in os.walk(HOME) for n in ds + fs]
    remote, errors = [], []
    for rem in (TURSO_REMOTE, ZENBOOK_REMOTE, BACKSTOP_REMOTE):
        r = rclone("lsf", "-R", rem)
        if r.returncode == 0:
            remote += [rem + "/" + x for x in r.stdout.split()]
        elif not not_found(r):
            errors.append("%s rc=%d %s" % (rem, r.returncode, r.stderr.strip()[:200]))
    named = sorted({m.group(0) for p in local + remote for m in [re.search(FRIEND_DB + r"[a-z2-7]*", p)] if m})
    if errors or named:
        log("FINAL_FAIL lazyboy-backup check backups naming a friend's database %s%s" % (named, (" unreadable " + "; ".join(errors)) if errors else ""))
        return False
    log("check ok: no backup names a friend's database (local %d, remote %d entries)" % (len(local), len(remote)))
    return True


def main():
    os.makedirs(HOME, exist_ok=True)
    prune_friends()  # first, before anything is read or dumped, whatever fails after it
    drop_raw_leftovers()
    failed = 0
    try:
        admin = admin_identity()
    except Exception as e:
        admin = None
        failed += 1
        log("FINAL_FAIL lazyboy-backup admin %s: %s (no copy that needs the admin runs tonight)" % (type(e).__name__, str(e)[:300]))

    jobs = []
    if admin:
        uid, db = admin
        d = os.path.join(TURSO_ROOT, db)
        rem = "%s/%s" % (TURSO_REMOTE, db)
        url, token = os.environ["LAZYBOY_TURSO_URL"], os.environ["LAZYBOY_TURSO_RO_TOKEN"]
        jobs.append(("turso:" + db, d, rem, ADMIN_KEEP,
                     lambda db=db, url=url, token=token, d=d, rem=rem, uid=uid:
                     turso(db, url, token, d, rem, keep=lambda c: keep_owner_rows(c, OWN_DB_ROWS, uid, own_db=True))))
        d = os.path.join(TURSO_ROOT, APP_DB)
        rem = "%s/%s" % (TURSO_REMOTE, APP_DB)
        url, token = os.environ["LAZYBOY_APP_URL"], os.environ["LAZYBOY_APP_RO_TOKEN"]
        jobs.append(("turso:" + APP_DB, d, rem, APP_KEEP,
                     lambda url=url, token=token, d=d, rem=rem, uid=uid:
                     turso(APP_DB, url, token, d, rem, keep=lambda c: keep_admin_app_rows(c, uid))))
        d = os.path.join(HOME, "snapshots")
        jobs.append(("zenbook", d, ZENBOOK_REMOTE, ZENBOOK_KEEP,
                     lambda d=d, uid=uid: sqlite_file("zenbook", ZENBOOK_SRC, d, ZENBOOK_REMOTE, 50,
                                                      keep=lambda c: keep_owner_rows(c, TELEMETRY_ROWS, uid))))
    d = os.path.join(HOME, "backstop")
    jobs.append(("backstop", d, BACKSTOP_REMOTE, BACKSTOP_KEEP,
                 lambda d=d: sqlite_file("backstop", BACKSTOP_SRC, d, BACKSTOP_REMOTE, 5,
                                         keep=lambda c: keep_owner_rows(c, BACKSTOP_ROWS, None))))

    for name, d, rem, keep, _ in jobs:
        prune(name, d, rem, keep)
    for name, d, rem, keep, run in jobs:
        try:
            log("ok %s %s -> %s" % (name, run(), rem))
        except Exception as e:
            failed += 1
            log("FINAL_FAIL lazyboy-backup %s %s: %s" % (name, type(e).__name__, str(e)[:300]))
            for p in glob.glob(os.path.join(d, "*.db")) + glob.glob(os.path.join(d, "*.check")):
                os.remove(p)  # never leave an unstripped raw copy
    if not check_no_friend_files():
        failed += 1
    raise SystemExit(1 if failed else 0)


if __name__ == "__main__":
    main()
