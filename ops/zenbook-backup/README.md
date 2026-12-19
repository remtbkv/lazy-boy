# The Zenbook's nightly backup

`backup.py` is `~/lazyboy-backup/backup.py` on the Zenbook (`ssh ubuntu`), run by the user unit
`lazyboy-backup.service` from `lazyboy-backup.timer` at 04:40 America/New_York, with its environment
from `~/lazyboy-backup/env` (mode 600) through the drop-in `lazyboy-backup.service.d/env.conf`. The
first commit of this directory is the file as lane 1904 deployed it on Oct 16, 2026 (sha256
`cf8f581c…`); the next is the change below. Known answers: `test_backup_run.py` (Phase 4a's
`test_backup.py`: a fake Turso over local SQLite files, `fake_rclone.py` for OneDrive) and main's
unit tests `test_backup.py`, `test_backup_70212*.py`, `test_backup_70716.py`, part of `npm test`:

```bash
python3 -m unittest discover -s ops/zenbook-backup -p 'test_*.py'
```

On local main this directory held lane 3149's Phase 1 file (ab94d7e) and its fixes until lane 71531
(Dec 18, 2026) brought Phase 4a's file (f2c8937, which the Zenbook runs since Oct 25) and lane 0953's
upload retry (lane/0953_backup_retry) onto it, keeping main's fixes: the per-table classification
below, the uid-shape check (fullmatch), the prune of raw `*.db` copies and `*.db-journal` files, and
`dropped=` in each `ok` line. The admin's uid comes from `lazyboy-app`'s users row, as in 4a;
Phase 1's `LAZYBOY_OWNER_UID` is no longer read.

Every copy keeps Rem's rows only. `CORE_ROWS`, `TELEMETRY_ROWS` and `BACKSTOP_ROWS` (and
`APP_TABLES` for `lazyboy-app`) name every table each copy may hold and its user column; a table not
named there fails that copy, which is then logged (`FINAL_FAIL lazyboy-backup <target> RuntimeError:
unclassified table(s) …`) and not uploaded. Adding a table to `src/lib/db.ts` fails `test_backup.py`
until it is named in backup.py. `TELEMETRY_ROWS` names the seven core tables as None, since the
Zenbook's sqld file keeps the frozen pre-cutover core copy until lane 1909 drops it, and Phase 4a's
`lifecycle_log` by `uid`.

## The rule it keeps

Rem, Oct 15, 6:21 PM: "Backups keep only Rem's rows" (RULINGS.md), because `/privacy` says a
friend's data is not backed up and a departed friend's is gone within five days. So, every night:

1. **The prune runs first and unconditionally.** Every backup of a database that is not the admin's
   (every file or directory whose name holds `lb-u-`: a friend's database has that name by
   construction, the admin's never) is deleted at any age, anywhere in `~/lazyboy-backup/` and in
   the three remotes (`onedrive-backup:lazyboy-turso`, `:lazyboy-db`, `:lazyboy-backstop`), the
   paths step 3 checks, before any store is read, so it runs even on a night nothing answers. Any
   other name (Rem's database under a name a restore gave it) is left alone.
2. **Copies of Rem's rows only.** The admin's database (named by his `users` row, checked by its
   `meta.owner_uid`), `lazyboy-app` filtered to his rows (unknown tables fail the copy), the
   Zenbook's telemetry file filtered to his uid, NULL (rows from before Phase 1 tagged them) and
   cpu_meter's `-` (a row naming no user), and
   the backstop recorder's file. A friend's database is never dumped. Token and lock rows are
   stripped and the file VACUUMed before it is compressed.
3. **The deletion check.** No file here or on OneDrive names a friend's database; the log says
   `check ok: …` or `FINAL_FAIL lazyboy-backup check …`, and the unit fails on the second.

Retention: 60 days for every copy (14 days on the Zenbook). PLAN §12.4's four days applied to copies
holding friends' rows; none does now, so the telemetry copies keep Rem's 60 rather than cutting his
own history of diagnostics to four.

## A failed upload, and the line a persistent failure leaves

Nov 13, 2026, 04:40: OneDrive answered all four uploads with 401 while reads on the account worked,
the job had no retry, and the unit sat in `failed` until a hand re-run at 9:50 PM (lane 0953,
`~/.claude/broke/scratch/rig_atomic/LAZYBOY_BACKUP.md`). Now each target's upload is tried 3 times,
15 and then 30 minutes apart (`RETRY_WAITS`), the same `.db.gz` to the same folder: a target that
uploaded is not redone and a retry makes no second snapshot (`rclone copy` skips a file already
there). Each try that fails logs `retry upload <file> -> <remote>: try N of 3 failed, next in Ns: …`.
A copy still failing after the last try, a failed admin read and a failed check each log one line
`FINAL_FAIL lazyboy-backup <target> <reason>`, and the run exits 1. Log lines pass through `mask()`:
token variables' values, `tempauth=`-style URL parameters and Bearer/Basic headers become `***`.
With every upload failing, a night takes about 45 minutes per target, 3 hours for four; the unit's
`TimeoutStartSec` is `infinity` (Type=oneshot), so systemd does not cut the waits short.

Two knobs, set by nothing on the Zenbook: `LAZYBOY_BACKUP_RETRY_WAITS` (seconds, comma-separated;
`0,0` in the tests) and `LAZYBOY_BACKUP_REMOTE` (default `onedrive-backup`). The fault injection
names a remote rclone does not have, so every rclone call fails and nothing on OneDrive is read,
written or deleted, while the rest runs as on any night (it reads Turso and writes local snapshots):

```bash
ssh ubuntu 'systemd-run --user --wait --collect -p EnvironmentFile=/home/remtbkv/lazyboy-backup/env \
  --setenv=LAZYBOY_BACKUP_REMOTE=lazyboy-nosuch --setenv=LAZYBOY_BACKUP_RETRY_WAITS=5,10 \
  /home/remtbkv/lazyboy-backup/backup.py; tail -25 ~/lazyboy-backup/backup.log'
```

Expected: rc 1, three tries per target, one `FINAL_FAIL lazyboy-backup` line each for the four
targets and the check. Delete the four local `.db.gz` files that run made; they are named in its
`retry upload` lines.

The unit files are in this directory as deployed (`lazyboy-backup.service`, `lazyboy-backup.timer`,
`lazyboy-backup.service.d/env.conf`).

## Installing it (lane 24, with Phase 4a, before `SIGNUPS=invite`)

Under DiveLoop's change lock (`~/diveloop-data/CHANGE_LOCK`, RULES 16):

```bash
ssh ubuntu 'cp -p ~/lazyboy-backup/backup.py ~/lazyboy-backup/backup.py.pre-4a'
scp ops/zenbook-backup/backup.py ubuntu:lazyboy-backup/backup.py
ssh ubuntu 'chmod 700 ~/lazyboy-backup/backup.py'
```

Two new variables in `~/lazyboy-backup/env`: `LAZYBOY_APP_URL` (`https://lazyboy-app-<org>.turso.io`)
and `LAZYBOY_APP_RO_TOKEN`, a read-only token for `lazyboy-app` minted inside the pipe that writes it,
never printed (`turso db tokens create lazyboy-app --read-only`). Then one run by hand,
`ssh ubuntu systemctl --user start lazyboy-backup.service`, and `tail -11 ~/lazyboy-backup/backup.log` (one line per step, eleven in all
since lane 71755 added the leftover sweep; ten before):
`prune friends`, `raw leftovers`, `ok turso:lazyboy`, `ok turso:lazyboy-app … users=1 …`, `ok zenbook`, `ok backstop`,
`check ok`. Rollback: `cp -p ~/lazyboy-backup/backup.py.pre-4a ~/lazyboy-backup/backup.py` (it backs up
no friend only while no friend exists), until the door opens.

**At door-open (before `SIGNUPS=invite`, lane 71737 F8):** delete the pre-4a copy, so no rollback can
restore a script that dumps `lazyboy-app` and the telemetry file with no row filter:

```bash
ssh ubuntu 'rm ~/lazyboy-backup/backup.py.pre-4a'
```

From then on, roll back only to an earlier commit of this file, which keeps the filter:
`git show <commit>:ops/zenbook-backup/backup.py > <file>`, then the `scp` and `chmod` above.

## Installing this version over Phase 4a's (lane 71531's merge, not installed as of Dec 18, 2026)

The same copy as above, under the change lock, with the backup named `backup.py.pre-71531` instead
of `.pre-4a`; the unit files are unchanged. No new variable: it reads the same four as Phase 4a.
What a night's log shows differently: each `ok` line carries `dropped=N` (other users' rows
deleted) beside `stripped=`; a failed upload logs `retry upload …` lines before it gives up; a failed
copy, admin read or check logs `FINAL_FAIL lazyboy-backup …` where 4a logged `FAIL …`; and a table
none of the `*_ROWS` names fails its copy (`unclassified table(s) [...]`) where 4a shipped it (in
the telemetry copy, filtered by any `user_id` or `uid` column it had). cpu_meter's `-` rows (no user) now ship; 4a deleted them.
