# ops/zenbook-backup

`backup.py` is the nightly backup on the Zenbook (`~/lazyboy-backup/backup.py`, run by its systemd
unit at 04:40 New York time; quota-forensic/BRIDGE.md, "The nightly snapshot"). The repo copy is
the source; the Zenbook runs whatever was last copied there by hand.

Every copy keeps Rem's rows only. `CORE_ROWS`, `TELEMETRY_ROWS` and `BACKSTOP_ROWS` name every
table each copy may hold and its user column; a table not named there fails that copy, which is
then logged and not uploaded. Adding a table to `src/lib/db.ts` fails `test_backup.py` until it is
named in backup.py.

Deploy (Rem):

1. Add `LAZYBOY_OWNER_UID=<Rem's uid, OWNER_UID in Production>` to `~/lazyboy-backup/env`. Unset,
   or not exactly a uid (12 characters of `a-z2-7`, no spaces or quotes), every copy fails.
2. Copy `backup.py` over `~/lazyboy-backup/backup.py` (keep mode 700) and run the unit once by
   hand; its log's three `ok` lines now carry `dropped=` beside `stripped=`.

Tests: `python3 -m unittest discover -s ops/zenbook-backup` (part of `npm test`).
