# Store migration: the app's data to Turso, the logs stay on the Zenbook

Status: **closed 2026-10-20 (lane 1908, section 12 "Outcome")**. Cut over 2026-10-16 07:52 UTC;
production runs on Turso `lazyboy` (lane 1903); R4's heavy-day read projection is missed (section 12);
lane 1909, the Zenbook cleanup, is still queued. Planned
2026-10-13; Rem held it to 2026-10-15 8:00 PM ("do it in 2 days, don't do it tonight"). Rem asked for it on 2026-10-12/13 after a 20-second Home load and
a search that sat on "Searching…" for 49 seconds. The work runs as headless lanes on the enterprise
seats, after STAT 139 work (section 7). This file is the contract every lane works from;
a lane that finds a premise here wrong stops and says so (its outcome log, section 12) rather than
working around it.

[Dec 11, 2026, on "lane 1909 ... is still queued" above: the repo records no run of lane 1909 (no commit names
it, and ops/zenbook-backup/backup.py still keeps the frozen core copy "until lane 1909 drops it"); its Oct 23 gate
has passed.]

[Dec 12, 2026, lane 70620: lane 1909 did run, on Oct 23 from 7:00 to 7:08 AM, and passed: it archived the
Zenbook's seven core tables, token and lock rows stripped, to
`onedrive-backup:lazyboy-db/archive/zenbook-core-final-20261023T110305Z.db.gz` and dropped them from sqld
(`~/.claude/broke/scratch/lazyboy_store/OUTCOMES.md`, "1909 Zenbook cleanup", and `markers/1909.done`). No commit
names it because it changed only the Zenbook.]

## 1. Why

Production's store is `sqld` on the Zenbook, reached from Vercel (iad1, AWS us-east-1) through a
Tailscale Funnel (quota-forensic/BRIDGE.md). Every request pays that path at least once: `auth()`
reads the Spotify token row from `meta` before anything renders.

- **Stalls.** The Zenbook's Windows host stalls several times a day. Its two Windows-side per-minute
  monitors (`netwatchdog.log`, `netlog.log`) show 103 gaps over 100 s from 2026-09-14 to 2026-10-12,
  five of them on Oct 12. One of them, from 7:55:24 to 7:55:44 PM on Oct 12, coincided with the open
  that took 18.4 s to first paint (`client_metrics` pv:3fqcm30m: fcp 18,385 ms, data-rendered 20,040 ms,
  history-ready 49,429 ms). Nothing in the app can make a query fast while the host serving it is
  frozen.
- **The Funnel's own cost.** `SELECT 1` from the Mac: 0.8 ms on the Zenbook's loopback (p90 1.4 ms,
  n=20), but 40-210 ms median and 58-840 ms p90 through the Funnel (n=30 per run, four runs on Oct 12
  between 7:58 and 8:31 PM), with ping at 13 ms. The overhead grows with the Zenbook's load.
- A normal (no stall) Home open on Oct 12 1:00 AM: data-rendered 3,310 ms, history-ready 5,755 ms.

## 2. Requirements (each is checked by a named lane)

| id | requirement | measured by |
|---|---|---|
| R1 | A store round trip from the production function (`SELECT 1`, n=30, three runs at different hours): p50 ≤ ⅓ of L2's Zenbook baseline p50 and p95 ≤ 100 ms. Target: p50 ≤ 15 ms, p95 ≤ 50 ms | `/api/cron/store-bench` (phase A), L2 baseline vs L3 after |
| R2 | When the Zenbook is down or frozen, no user-visible request gets slower by more than 50 ms or fails | fault injection in L3: the meter frozen with SIGSTOP (connections hang, as in a host stall), timed on the bench and cron routes as proxies (Home and search need a Spotify session a lane does not have) + unit tests in phase A |
| R3 | Search is usable within 300 ms of Home's first paint on any repeat visit, and within 2 s on a first visit | `lb:index-idb` / `lb:history-ready` marks on /usage, L8 |
| R4 | Turso stays inside its free plan with room, projected from a **heavy** day (the ledger's busiest `sync_tick_landed` day), not an average one: ≤ 50% of 500M rows read and ≤ 10% of 10M rows written per month, plus a growth term: reads rise ~12,000 rows a day for every day of history at Oct 14's 44 all-time recomputes (§3; multi-user PLAN §8.1, 01c §5.9). R4 is for one user; the multi-user plan re-checks it at N users | the daily usage record (phase A item 7) + `turso plan show`, L4 and L8 |
| R5 | No data lost or changed by the move: every core table's row count equal at the snapshot; `verify-derived.mjs` green against Turso; every play the Zenbook's backstop recorder captured during the freeze present in Turso after the first sync; Rem stays signed in (the Spotify token rows on Turso are the newest) | L3 |
| R6 | No new alerting mechanism, and nothing that bills. Binds lanes 1901-1911, not the multi-user phases, whose alarm is multi-user PLAN §7.10 | all lanes |

If R1 is not met once the data is on Turso, the lane does not tune its way around it: it records the
numbers in its outcome log and stops the chain before the browser-cache phase, because the plan's
premise failed.

## 3. Measured facts this plan rests on (2026-10-12/13)

- **Reads are small.** The store meter (READ_QUOTA.md, "Measured reads") logged 1,430,580 rows read by
  production traffic from 9 PM Oct 12 to 6 PM Oct 13 (meter log hours 01-21 UTC), about 50-60M a month;
  its hourly totals match sqld's own cumulative counter within ~100 rows. sqld's counter read 246.8M
  total on Oct 12 (~115M/month if it dates from the Aug 8 move). Turso's free plan allows 500M.
- **Writes are small and mostly logs.** 11,136 rows written on Oct 13 UTC; `INSERT INTO api_log` was
  8,072 of them (72%). ~330K/month against 10M.
- **One query dominates reads**: the all-time recompute's plays scan (`orderedRealPlays`, ~50,500 rows
  read per run; this line first named the history payload, which multi-user PLAN §8.1 and 01c §2.2
  separate from it by their logged SQL prefixes), rebuilt after every sync that lands a play, app open
  or not: 23 runs, 1.16M of the day's 1.94M. It is bounded by the slow
  marker (published at most every 10 min), so its ceiling is 144 runs a day, ~7.3M, ~220M a month
  at today's size; a long listening day gets near that. It also grows with history: ~12,000 rows a
  day more for every day of history at Oct 14's 44 runs (01c §5.9), and phase E's browser cache does
  not touch it. With the orphan passes below,
  a heavy month is ~280M (56%): that is why R4 projects from a heavy day and why lanes 1910-1911 run.
- The meter cannot attribute statements sent as one `sequence` (the cold-start `executeMultiple` of
  `CREATE TABLE IF NOT EXISTS`); they read a handful of schema rows each and are not in its totals.
- **The largest variable read did not run that day**: the unscoped orphan-flag pass
  (`recomputeOrphanFlags()` with no scope, run when the library's playlist id set changes) reads
  **5,102,733 rows** at 21,950 plays (its WHERE clause as a `SELECT count(*)` through the meter,
  Oct 13). The read ledger shows about three a week, so ~65M a month, growing with history. With it
  the month projects to ~120M (24% of the free plan); lanes 1910-1911 scope it to the playlists that
  changed and ship the identity-first orphan predicate with the scoping, pinned by a known-answer test
  (multi-user PLAN §8.2): with today's predicate a scoped pass still costs plays × members on a busy
  playlist; the rewrite makes it ~5-10 rows a play. On the Oct 14 backup copy (22,040 plays) both forms
  give the same verdict on every play, 1,162 orphans each, walking 379.9 rows a play against 2.6.
- **Turso org `remtbkv`**: plan `starter` (free), overages disabled, quota resets at the start of each
  month (UTC). One database, `lazy-boy`, group `default`, primary `aws-us-east-1` (the same AWS region
  as Vercel's iad1), not blocked, holding the August 8 state. `turso` CLI v1.0.26 at `~/.turso/turso`,
  not logged in; it works with `TURSO_API_TOKEN="$TURSO_PLATFORM_TOKEN"` from `.env.local`.
- **Vercel**: production deploys on every push to `main` (git-connected; something pushes `main` at
  about 7 AM: `git reflog show origin/main`). Production env holds `TURSO_DATABASE_URL`/`TURSO_AUTH_TOKEN`
  (Production + Preview), `TURSO_PLATFORM_TOKEN`, `TURSO_ORG`, `CRON_SECRET`, `CRONJOB_API_KEY`,
  `CRONJOB_JOB_ID`. Preview deployments use the production store.
- **Pingers**: the Zenbook's `lazyboy-cron-sync.timer` hits `/api/cron/sync` every 2 min (Vercel's
  log showed one hit per 2 min, matching the timer, on Oct 12). The route's daily block, keyed on an
  `x-vercel-cron` header Vercel does not send (QUEUE.md C2), **has never run**: `client_metrics` still
  holds rows from Aug 11 and `api_log` from Aug 9 despite 30-day retention, so the daily heal, the
  prunes and the cron-job.org watchdog are all dead. Whether a cron-job.org job fires at all is
  unverified. The comment at `route.ts:49` mentions a second external pinger; nobody has identified it.
  [Dec 12, 2026, lane 70620: that comment ("Backstop sync, triggered by the schedulers") has moved and now names
  both pingers, the Zenbook's `lazyboy-cron-sync.timer` and the cron-job.org job.]
- **The quota guard is dead too**: `/api/cron/usage-check` writes a `usage_check` ledger row per call,
  and the last one is from 2026-08-10. Nothing watches Turso's usage today.
- Vercel's runtime logs age out within about an hour (`src/instrumentation.ts`), so "the last N days
  of `vercel logs`" is never available; history lives in the ledger and `client_metrics`.
- **The Zenbook reboots at about 3:00 AM daily** (`uptime -s` = 03:01 on Oct 12 and Oct 13).
- **@libsql/client** maps `libsql://` to `wss://` unless told to prefer HTTP; the app's fetch override
  (store-fetch.ts) only applies to HTTP. Use the `https://` form of the Turso URL.
- The Zenbook's sqld JWT (`TURSO_AUTH_TOKEN` today) was minted about Aug 8 for 12 months.
- The Funnel's certificate for `ubuntu.tail026729.ts.net` expires **2026-11-08 19:57 UTC** and has
  failed every renewal since Oct 10 (ACME 409 `alreadyReplaced`, tailscale 1.102.2; 1.104.1 available).

## 4. Decisions

- **Core data to Turso's free plan, in a new database `lazyboy` in group `default` (aws-us-east-1).**
  Zero cost, same libSQL protocol the app already speaks, same AWS region as the functions. The old
  `lazy-boy` database is left untouched (deleting it is Rem's call, section 12).
- **Telemetry stays on the Zenbook** (Rem, Oct 13: "Other stuff should be kept in the Zenbook"):
  `api_log`, `client_metrics`, `usage_ledger`. They are written constantly, read only by /usage and
  diagnostics, and none of them feeds a decision on a user path (checked: `api_log` is read by
  `getApiLogSummary` for a log line, `getRecentlyPlayedQuotaWindows` and `getSpotifyCallBreakdown` for
  /usage only). Moving them off Turso keeps ~75% of writes and the /usage reads off the free quota, and
  keeps their history where it already is. The cost: /usage and the logs depend on the Zenbook and the
  Funnel (and so on the certificate fix, phase F), and phase A's split code plus its review round.
  **Open question to Rem (2026-10-13):** the plan review (an unprimed Fable read) argued for moving the
  three log tables to Turso too. They are ~3% of the free write limit and a sliver of the reads, and
  moving them would drop phase A's split, lanes 1902's review round and 1909, the second backup, and the
  app's last dependency on the laptop and its certificate. The lanes follow Rem's instruction until he
  answers; if he says "move the logs too", the director rewrites this section and removes those lanes
  before 1901 starts.
- Rejected: AWS (EC2 ~$125/yr, Lightsail ~$60/yr; Rem: not worth it for this app); stopping a server
  at night (Lightsail bills stopped instances; EC2 still bills the IP and disk); a Cloudflare quick
  tunnel (66-69 ms median vs the Funnel's 40-43 ms in an A/B on Oct 12); splitting reads by path inside
  the core data (the background jobs write what search reads, so they must share a store).

## 5. Target

```
Vercel functions (iad1)
  ├─ core client ──HTTPS──► Turso `lazyboy` (aws-us-east-1)
  │     tracks, plays, contexts, meta, playlists, playlist_tracks, saved_tracks
  └─ telemetry client ──HTTPS──► https://ubuntu.tail026729.ts.net (Funnel) ─► lazyboy-meter :8090 ─► sqld :8092
        api_log, client_metrics, usage_ledger            (never awaited on a user path)
Zenbook: sqld (telemetry + the frozen pre-cutover core copy for 7 days), backstop recorder,
         nightly backups of BOTH stores, the 2-min cron pinger, the meter
```

[Dec 12, 2026, lane 70620: the telemetry store holds five tables, not three, since 751e0498 (Oct 16): api_log,
client_metrics, usage_ledger, cpu_meter and budget_days (src/lib/db.ts, the TELEMETRY_SCHEMA and the note above
getTelemetryClient).]

[Dec 12, 2026, lane 70620: since multi-user Phase 1 (32f9e7dc, re-applied as 4b44cf04, Oct 16) there is one
client per user database, reached only through `forUser(uid)` in src/lib/db.ts. `OWNER_UID` maps to `lazyboy`
(TURSO_DATABASE_URL); any other database's URL comes from `STORE_URL_TEMPLATE` (unset in Phase 1, .env.example).
docs/multi-user/PHASE1.md.]

[Dec 12, 2026, lane 70620: lane 1909 archived and dropped the frozen core copy on Oct 23 (see the bracket under
the Status line); the Zenbook's sqld has held only the telemetry tables since.]

Env (Production, Preview and `.env.local`):

| var | value |
|---|---|
| `TURSO_DATABASE_URL` | `https://lazyboy-remtbkv.aws-us-east-1.turso.io` (confirm the hostname with `turso db show lazyboy`) |
| `TURSO_AUTH_TOKEN` | `turso db tokens create lazyboy` (full access, no expiry) |
| `TURSO_DATABASE_NAME` | `lazyboy` (Production only; the usage-check guard reads it) |
| `TELEMETRY_DATABASE_URL` | `https://ubuntu.tail026729.ts.net` |
| `TELEMETRY_AUTH_TOKEN` | the Zenbook sqld JWT (today's `TURSO_AUTH_TOKEN` value) |

[Dec 12, 2026, lane 70620: Preview has had no `TURSO_*` variables since lane 1903 removed them (section 12,
"1903"), and `TURSO_AUTH_TOKEN` has held the Turso `lazyboy` token since that flip; "today's" in the last row
means Oct 13.]

With `TELEMETRY_DATABASE_URL` unset, or equal to `TURSO_DATABASE_URL`, telemetry uses the core client:
tests, dev and today's single-store setup behave exactly as now.

[Dec 17, 2026, lane 71242: since multi-user Phase 1 (32f9e7dc, re-applied as 4b44cf04, Oct 16) there is no single
core client. With `TELEMETRY_DATABASE_URL` unset, or equal to `TURSO_DATABASE_URL`, telemetry gets its own client
to that same URL, with the same token and the core retry ladder (src/lib/db.ts:194 and :268-270, `initTelemetry`),
so the log tables sit in the same store as the listen history (`lazyboy`, or `data/listens.db` when
`TURSO_DATABASE_URL` is blank too; .env.example:51-54). It creates them only where `mayApplySchema` allows, in
production or on a local `file:` URL (db.ts:273 and :335-336, c09f6fa9).]

## 6. Phase A: the code split (lane L1, reviewed by L2)

All in `src/lib/db.ts` unless named. Branch `store-split` in a worktree.

1. **Two clients.** Keep `getClient()` for core. Add `getTelemetryClient()`: when
   `TELEMETRY_DATABASE_URL` is set and differs from the core URL, its own client (same `createClient`
   options) with a store fetch of **one attempt and a 4 s timeout**; otherwise it returns `getClient()`.
   Add the options to `makeStoreFetch` (`{ attempts, attemptTimeoutMs }`), defaults unchanged (3, 15 s),
   with tests in `tests/store-fetch.test.ts`.
   [Dec 12, 2026, lane 70620: `getClient()` was removed by multi-user Phase 1 (32f9e7dc, re-applied as
   4b44cf04); a user's database is reached through `forUser(uid)`.]
2. **Split `init()`** into a core init (core tables, their migrations and indexes) and a telemetry init
   (the three telemetry tables, `idx_api_log_*`, `idx_client_metrics_ts`, the `api_log.source`
   migration). Same client → run both, as today. A separate telemetry client never creates core tables
   and the core client never creates telemetry tables.
3. **Route every telemetry function to the telemetry client**: `logSpotifyRequest` (and its prune),
   `getSpotifyCallBreakdown`, `getRecentlyPlayedQuotaWindows`, `pruneApiLog`, `pruneClientMetrics`,
   `getApiLogSummary`, `ledgerAdd`, `ledgerSet`, `readLedger`, `ledgerDayModeledTotal`,
   `recordClientMetrics`, `getClientLoadSpeed`. Grep proof required in the commit message: no SQL that
   names `api_log`, `client_metrics` or `usage_ledger` runs on `getClient()`, and no SQL on the
   telemetry client names a core table. No batch mixes the two.
4. **No user path waits on telemetry.** `/api/metrics` validates, returns 204, and records in Next's
   `after()`. Existing `void …catch(() => {})` call sites stay as they are. `instrumentation.ts` keeps its
   await (errors only) but now rides the 4 s single attempt.
5. **The bench route** `src/app/api/cron/store-bench/route.ts`: `CRON_SECRET`-gated exactly like
   `/api/cron/sync` (401 otherwise; reuse that route's comparison, don't write a fourth copy if a shared
   one is easy). `?store=core` (the default): `SELECT 1` ×30 serial, one-key `meta` read ×10, and
   `getHistoryIndex(null)` ×2 (uncached). `?store=telemetry`: `SELECT 1` ×10 on the telemetry client,
   each under its 4 s timeout. Returns JSON: per probe n, p50, p95, max (ms) and failures, plus
   `VERCEL_REGION`, the store hostname (never a token) and whether the instance was cold. Reads only.
6. **/usage survives a dead telemetry store.** `usage/page.tsx` loads core and telemetry reads in one
   `Promise.all`; make the telemetry half `Promise.allSettled` with an empty state per section, so a
   frozen Zenbook costs that page its log sections after 4 s, not the whole page.
7. **The daily chores run again (QUEUE.md C2, spec in `~/.claude/burn/20261003/lazyboy-review.md`
   § C2).** Give them their own route, `/api/cron/daily`, in `vercel.json` at `0 9 * * *`, added beside
   `/api/cron/sync`'s existing `0 7 * * *` entry, not in place of it (07:00 UTC holds the Zenbook's
   nightly reboot, which fails the chores' telemetry steps; the sync entry is the last-resort capture
   when both pingers are down; multi-user PLAN §10.2 edit 8), `CRON_SECRET`-gated, so no header sniffing is needed, and remove the dead `x-vercel-cron` branch from
   `/api/cron/sync`. The daily route also runs the usage-check reconciliation (the logic in
   `src/app/api/cron/usage-check/route.ts`, imported rather than copied) so Turso's real month-to-date
   usage lands in the ledger every day and shows on /usage. It does not notify anyone (R6). The first run
   prunes ~80K old `api_log` rows on the telemetry store: one indexed DELETE, fine.
   [Dec 12, 2026, lane 70620: the burn review was offloaded on 2026-10-25 to
   `onedrive-backup:claude-burn-archive/burn-20261003.tar.zst` (~/.claude/burn/OFFLOADED.md). Lane 1901 put the
   usage-check logic in `src/lib/usage-check.ts` (75aea82b); the route imports `runUsageCheck`.]
8. **The meter's core fence** (`ops/zenbook-meter/meter-proxy.mjs`): while the file
   `~/lazyboy-sqld/FENCE_CORE` exists, the meter answers HTTP 503 to any request carrying a statement
   that names a core table after `FROM`, `JOIN`, `INTO`, `UPDATE`, `TABLE`, `ON` or `table_info(`
   (case-insensitive, stored SQL resolved as the meter already does). Telemetry statements pass (mind
   `client_metrics.meta`, a column, not the table). Off by default. Lane 1903 turns it on the moment
   production runs on Turso: any old deployment a pinned tab still talks to, a dev server on the old
   `.env.local`, or a forgotten script then fails loudly instead of writing plays, or a rotated Spotify
   token, into a store nobody reads. A `node:test` suite next to it pins the classifier on every SQL
   string in `src/lib/db.ts` (grep them out): every core statement fenced, every telemetry statement
   passed.
9. **Tests** (vitest, the simulated environment in `tests/`): telemetry rows land in a second file
   store and core rows in the first; with the telemetry store unreachable (a fetch that never resolves,
   and one that rejects) a sync and the Home payload read finish within their normal time and succeed;
   with `TELEMETRY_DATABASE_URL` unset every existing suite passes unchanged; the bench and daily routes
   answer 401 without the secret, and the daily route runs each chore once (spies). Fix the two date
   time-bomb tests first (QUEUE.md T1) so the suite starts green.
10. **Docs in the same branch**: db.ts header (the "ONE client" rule becomes "two clients: core for the
   app's data, telemetry for the three log tables; a core path never awaits telemetry"), CLAUDE.md,
   docs/ARCHITECTURE.md, docs/GOTCHAS.md (the daily route, the fence), `.env.example`,
   `ops/zenbook-meter/` (README lines in BRIDGE.md).

## 7. The program

Lanes live in `~/.claude/broke/wavequeue/rem/` (enterprise only: never the personal seat) and are
numbered 19xx so they sort after STAT lanes. Each starts with
`python3 ~/.claude/broke/scratch/lazyboy_store/gate.py <its file> <flags>`; exit 3 means it re-queued
itself and must end at once. `--stat-first` defers while a STAT 139 controller has lanes running or
waiting, or a due STAT lane is queued (Rem, Oct 13: STAT first; this runs on what is left). Markers are
in `~/.claude/broke/scratch/lazyboy_store/markers/`: `<lane>.done` means its pass condition held,
`<lane>.blocked` that it stopped (one line of why). Outcomes go to
`~/.claude/broke/scratch/lazyboy_store/OUTCOMES.md`; the standing rules for every lane are in
`~/.claude/broke/scratch/lazyboy_store/RULES.md`.

| lane | does | effort | after | gate flags |
|---|---|---|---|---|
| 1901 L1 | phase A build | high | `stat_idle` (written by the watcher below) | --stat-first |
| 1902 L2 | adversarial review of L1, deploy, telemetry env, R1 baseline | xhigh | L1 | --stat-first |
| 1907 L7 | Funnel certificate (phase F); not behind STAT: a Nov 8 deadline that breaks production | high | – | --night 45 --quiet-app |
| 1903 L3 | cutover (phase C), fault injection | high | L2, L7 | --night 120 --quiet-app |
| 1904 L4 | aftercare (phase D) | medium | L3 | --stat-first |
| 1905 L5 | browser search cache (phase E) | high | L3 | --stat-first |
| 1906 L6 | adversarial review of L5, deploy | xhigh | L5 | --stat-first |
| 1908 L8 | outcome check after 3 days of real use | medium | L6 | --stat-first --age 1906.done 72 |
| 1909 L9 | archive and drop the Zenbook's stale core tables | medium | L4 | --stat-first --age 1903.done 168 |
| 1910 L10 | scope the orphan-flag pass to changed playlists, with the identity-first predicate (§3) (R4 headroom) | high | L3 | --stat-first |
| 1911 L11 | adversarial review of L10, deploy | xhigh | L10 | --stat-first |

Rem, Oct 15, 6:21 PM (docs/multi-user/RULINGS.md): through Friday Oct 16, lanes 1901-1906 and 1910-1911 run
alongside STAT. Their briefs call gate.py without `--stat-first`, and 1901 no longer waits on `stat_idle`; STAT lanes
still start first, by name order. 1908 and 1909 keep `--stat-first`.

A LaunchAgent on the Mac, `com.remtbkv.lazyboy-statwatch`, runs `gate.py --mark-idle` every 10
minutes and writes `markers/stat_idle` the first time STAT has nothing running, waiting or due, so
the chain's first lane waits on a file instead of being spawned and deferred all evening; lane 1904
removes the agent. All lanes are queued at once; the `after=` markers and the gate order them. 1907 and the 1901-1902
pair run independently; 1904, 1905 and 1910 run in parallel after the cutover. Their code is disjoint;
their docs overlap, so each rebases onto `origin/main` before it pushes (RULES 5) and merges both
sides of a doc conflict.

## 8. Phase C: cutover runbook (L3)

The whole run fits 120 min (the gate's `--night 120`); the freeze, step 2 to step 12, is at most 45
min. Abort at any step before 9 = re-enable the pingers, change nothing in Vercel, write the reason in
the outcome log. All times local. Vercel commands run with `--cwd /Users/remtbkv/projects/lazyboy`
(the project link, `.vercel/`, is gitignored and exists only in the shared checkout). Store reads on the
Zenbook during and after the fence go to sqld directly (`127.0.0.1:8092`, over `ssh ubuntu`), never
through the meter. Comparison work uses a small script in the lane's scratch with its own
`npm i @libsql/client@0.17.3` there; `CRON_SECRET` comes from `.env.local`.

1. **Preconditions**: the 1902 and 1907 markers exist, and 1902's says the fence-capable meter is
   deployed; the gate passed; `broke --list` shows no other lazyboy lane running.
2. **Pingers off**: `ssh ubuntu systemctl --user disable --now lazyboy-cron-sync.timer` (disable, so the
   3 AM reboot cannot bring it back). Then watch `vercel logs --since 10m --json` for 6 minutes: any
   `/api/cron/sync` hit now comes from another pinger. If there is one, try to identify and pause it
   (cron-job.org: `vercel env pull --environment production <scratch file>` for `CRONJOB_API_KEY`; a
   sensitive variable does not pull, and then the lane cannot pause it). An unpaused pinger does not
   abort the run: writes it lands on the Zenbook between steps 4 and 10 are plays the next sync re-reads
   from Spotify and `meta` values the app recomputes; the tokens are handled in step 10. Record it.
3. **Quiet**: the meter log shows no statement with `rw > 0` for 6 consecutive minutes (at most 15 min
   of waiting; with a live second pinger, take the snapshot between two of its ticks). Record `T_snap`.
4. **Snapshot** on the Zenbook with SQLite's backup API from `~/lazyboy-sqld/data/dbs/default/data` (as
   `~/lazyboy-backup/backup.py` does) into `~/lazyboy-migrate/core-<stamp>.db`; `PRAGMA integrity_check`
   = ok; record per-table counts for the seven core tables and `max(played_at)`.
5. **Strip**: on the copy, `DROP TABLE api_log; DROP TABLE client_metrics; DROP TABLE usage_ledger;
   PRAGMA journal_mode=DELETE; VACUUM;` then `integrity_check` and the seven counts again. List
   `sqlite_master` and note anything unexpected (an sqld-internal table) before importing. Copy the file
   to the lane's scratch on the Mac.
6. **Import**: `TURSO_API_TOKEN=… ~/.turso/turso db create lazyboy --from-file core.db --group default
   --wait`. If the CLI refuses the file, use `--from-dump` with `sqlite3 core.db .dump`. Never touch
   `lazy-boy`. Read the hostname from `turso db show lazyboy`.
7. **Verify on Turso** (R5): the seven counts and `max(played_at)` equal step 4; 20 random `plays` rows
   and 20 random `tracks` rows equal column by column against the snapshot file; the `meta` key set
   equal; `scripts/verify-derived.mjs` green with `TURSO_DATABASE_URL`/`TURSO_AUTH_TOKEN` set to Turso
   for that one command. **Never `--demo` against a real store.**
8. **Tokens for the store**: `turso db tokens create lazyboy` (the app's) and `--read-only` (backups,
   lane 1904), straight into mode-600 files in scratch. Note: this full-access, no-expiry token is the
   credential multi-user Phase 2 invalidates before it mints the group token; dev gets a token of its
   own after that (multi-user PLAN §11.4).
9. **Flip** Production only: `TURSO_DATABASE_URL` (the `https://` form), `TURSO_AUTH_TOKEN` and
   `TURSO_DATABASE_NAME=lazyboy`. `vercel env add <NAME> production --force`, value on
   stdin (not on the command line, where `ps` shows it). Delete Preview's `TURSO_*` variables
   (`vercel env ls preview`, then `vercel env rm <NAME> preview`): otherwise a preview's `init()` runs a
   branch's schema against production and any preview reads every row (multi-user PLAN §10.2 edit 2).
   §3 records the store variables as one Production + Preview pair, and Vercel does not say what
   removing one environment from a shared variable does, so `vercel env ls production` must show both
   store variables before any redeploy; a production build without them falls back to
   `file:data/listens.db` (`db.ts:127-128`) and fails every query. Then `vercel redeploy <url> --target production`
   with `<url>` from `vercel ls lazy-boy --prod` (not `vercel --prod`, which uploads a working tree).
   [Dec 12, 2026, lane 70620: the `db.ts:127-128` above are now the `FILE_URL` and `url` lines in db.ts's
   "Clients" section.]
   Wait for Ready; record the new deployment url.
10. **Fence and tokens**, at once: `ssh ubuntu touch ~/lazyboy-sqld/FENCE_CORE`. From here every
    statement naming a core table that reaches the Zenbook through the Funnel gets a 503, so an old
    deployment can no longer write a play or rotate a token there. Then compare `meta.spotify_tokens` and
    `meta.spotify_tokens_dev` between the Zenbook (read on sqld directly) and Turso, on `refreshToken`
    and `expiresAt`. If the Zenbook's row differs and its `expiresAt` is later, write its value to Turso;
    if Turso's is later, keep Turso's. Repeat this compare after step 12 and as your last action. A dead
    refresh token on Turso is what logs Rem out (`auth.ts`, `clearTokensIfStale`).
11. **Smoke**: three bench runs (R1: numbers, `VERCEL_REGION`, core host = Turso); one `/api/cron/sync`
    with the secret answers ok and Turso's `meta.last_sync` moved; the meter log shows the fence's 503s
    (old deployments, a dev server) and their sources; watch them stop over 30 minutes rather than chase
    each one (pinned tabs reload to the new build through build-skew). Note (multi-user PLAN §10.2):
    Skew Protection is a Pro feature, the team is on Hobby, and production shows no pinning today, so
    after the flip old tabs reach the new deployment and old deployments answer only on protected URLs.
    Fence hits should come from dev servers and scripts; an old deployment in the meter's log means
    someone reached a protected deployment URL, which is worth a look rather than a wait.
12. **Pingers on**: `systemctl --user enable --now lazyboy-cron-sync.timer`; resume anything you paused
    in step 2. Three ticks answer 200 and Turso's `meta.last_sync` moves with each.
13. **Missed plays** (R5): compare the backstop recorder's plays (`~/lazyboy-recorder/backstop.db`) from
    `T_snap - 10 min` to now with Turso's. Spotify's recently-played covers the last 50 plays, so the
    first sync should already have them; if any are missing, read the script's known issue (QUEUE.md D3)
    and replay with `scripts/backfill-from-backstop.mjs --db <turso url>` and Turso's token.
14. **Fault injection** (R2): first time three `/api/cron/sync` calls, a minute apart, as the normal
    spread (that route waits on Spotify, so its own time varies). Then find the meter's pid
    (`systemctl --user show -p MainPID lazyboy-meter`) and `kill -STOP <pid>`: its socket stays open and
    requests hang, as in a host stall. Within the next 3 minutes: the core bench's p50 is within 50 ms
    of step 11's, and three `/api/cron/sync` calls succeed inside the spread you just measured. The
    `?store=telemetry` bench shows the 4 s failures, which is the point. `kill -CONT <pid>` and confirm
    telemetry rows arrive again.
15. **Dev**: keep a mode-600 copy of `.env.local` in scratch, then point `.env.local` at the new layout
    (section 5) so dev reads and writes production's data again.
16. Final token compare (step 10's rule). Delete the plaintext scratch copies on the Mac: step 5's core
    snapshot (both token rows) and step 15's mode-600 copy of `.env.local` (every secret) (multi-user
    PLAN §10.2 edit 5). Record every step's evidence in the outcome log; write the marker.

**Rollback.** Before step 12: remove `FENCE_CORE`, flip the env back, redeploy; the Zenbook's core
tables are untouched since `T_snap`. After step 12 the Zenbook copy is stale: dump Turso's core tables
(`turso db shell lazyboy .dump`), `sudo systemctl stop lazyboy-sqld`, load the dump into a copy of the
Zenbook file, swap it in, `sudo systemctl start lazyboy-sqld`, remove `/srv/lazyboy-sqld/FENCE_CORE`, then flip back
(since 2026-10-16 sqld runs as `lbsvc`: ops/zenbook-meter/README.md).
Write down which way the data went. Note: multi-user Phase 0 lands before step 9, so the deployment a
one-click rollback could reach during the cutover was built after the `AUTH_SECRET` rotation
(multi-user PLAN §10.2).

## 9. Phase D: aftercare (L4)

- **Backups**: `~/lazyboy-backup/backup.py` backs up both stores nightly: Turso's core (a dump with the
  read-only token, loaded into SQLite, `integrity_check`, counts equal to Turso's, gzip, rclone as today)
  and the Zenbook file (telemetry). It also deletes the `-wal`/`-shm` files it leaves next to snapshots
  (98 MB of them on Oct 13). Test one restore end to end.
- **Backup shape** (multi-user PLAN §10.2 edits 4 and 7). Write the Turso side as a list of
  `(database, retention)` pairs, starting with `("lazyboy", 60 days)`. Run each database's retention
  prune first and unconditionally, and log it (today's script prunes only at the end of a successful
  run, so a failed night skips every prune). Keep the source counts, `count(*)` per table on the store,
  against the loaded dump, and require the CLI's exit status and, for a `.dump`, the closing `COMMIT;`.
  That costs ≤ ~45,800 rows a night if Turso charges a `count(*)` for every row, a few hundred if it
  counts pages; one read of Turso's usage before and after settles which. Strip the `spotify_tokens%`
  and `lock:%` rows from `meta` in every copy before it is compressed; the cutover's own snapshot keeps
  them (R5). The nightly job also copies `~/lazyboy-recorder/backstop.db` (31 MB, one file, the only
  copy of 122 of Rem's plays and the loss-repair path for every recorder window), kept 60 days like
  Rem's store. Note: a backup then carries no token rows, so restoring `lazyboy` from one brings back
  no token and capture stops until Rem signs in, with the recorder covering him meanwhile; the restore
  test should expect that sign-in, and a `meta` count short by the stripped rows.
- **Quota visibility**: `TURSO_DATABASE_NAME=lazyboy` in Production; call `/api/cron/usage-check` once
  and check it reports `lazyboy`'s real usage; confirm the daily route (phase A item 7) wrote today's
  usage row to the ledger after 09:00 UTC. The cron-job.org job that used to call the guard has not run
  since 2026-08-10 (the last `usage_check` ledger row): if `CRONJOB_API_KEY` pulls, read the account's
  jobs and record whether the usage-check job exists and is enabled. Do not create or re-enable any job
  (R6); if it is dead, add one line for Rem to NEEDS_REM.md.
- **Docs**: BRIDGE.md (the Zenbook is the telemetry store, backstop and backups; core moved),
  READ_QUOTA.md (the meter now sees telemetry only; Turso's usage comes from the guard and
  `turso plan show`), GOTCHAS.md, CLAUDE.md.
- **The 7-day cleanup** is lane 1909, already queued and gated on the L3 marker's age: it archives
  the Zenbook's stale core tables (snapshot, token rows stripped as above, gz, rclone) and then drops them from sqld so nothing can
  read a week-old copy by mistake.
  [Dec 12, 2026, lane 70620: 1909 ran on Oct 23; see the bracket under the Status line.]

## 10. Phase E: search from the browser's copy (L5, reviewed by L6)

Search already matches in the browser once both payloads are in memory (18 ms per query in `lb-perf`);
the wait is the download on every visit, which the history half repeats after any new play.

- Keep the last good `/api/search/library` and `/api/search/history` bodies in IndexedDB, keyed by
  `(userKey, epoch, kind, segment, version, shape)`, with `shape` the payload shape
  (`LIBRARY_INDEX_SHAPE`, `HISTORY_INDEX_SHAPE`). `userKey` is an opaque user key the `(app)` layout
  renders, a constant until multi-user Phase 1's uid replaces it: no user id reaches the browser today,
  and the email, the random `sub` and `me_id` are each wrong for it. Stamp each stored body with it.
  The epoch and segment dimensions save a second migration of browser data when the multi-user plan's
  P3 lands (multi-user PLAN §10.2 edit 3, §9.1). On Home
  mount, before the network, read them and build `entries` at once; mark `lb:index-idb`. Then fetch as
  today (the browser revalidates with the ETag) and swap in the fresh pair when it lands; store it.
- Same validators as the network path (`fetchPayload` checks); a stored body that fails them is deleted.
  A different user key clears the store, and the browser clears it when the sign-out form submits. Storage failures (private mode, quota) fall back to
  today's behaviour silently.
- The day list also derives from the history payload: a stored copy may be minutes old until the fresh
  one lands. Today stays the server's (`initialTracks`), so check that a stored payload never replaces a
  fresher day the page already holds.
- Add `index-idb` to `SUMMARY_EVENTS` so /usage shows it. Unit-test the cache module behind a small
  storage interface (no new dependency); there is no Spotify login for a headless check, so real use is
  the end-to-end test (L8).

## 11. Phase F: the Funnel certificate (L7)

Deadline 2026-11-08 19:57 UTC. Telemetry needs the Funnel after the move; until the move, everything
does. At night (gate), on the Zenbook: back up `/var/lib/tailscale/certs/`, upgrade tailscale
(`sudo apt-get install --only-upgrade tailscale`), and watch the journal for a successful renewal. If it
still fails with `alreadyReplaced`, move the cached `ubuntu.tail026729.ts.net.crt` and `.key` aside and
run `sudo tailscale cert ubuntu.tail026729.ts.net` to order a fresh certificate. Pass: `openssl s_client`
shows `notAfter` later than 2026-11-08 and a store query through the Funnel succeeds. A failure restores
the backup and stops with the evidence in the outcome log. The L7 marker means "finished, Funnel untouched
now", whatever the outcome, so the cutover never runs while the Funnel is being changed.

## 12. Outcomes and open items

Folded in from `~/.claude/broke/scratch/lazyboy_store/OUTCOMES.md` by lane 1904 on 2026-10-16
(entries 2013, 1901, 1902, 1907, 1903, 1910, 1904) and by lane 1908 on 2026-10-20 (1905, 1906,
1910b, 1911, 1908; 1909 has not run). Each lane's step-by-step evidence is in its scratch `NOTES.md`
(`~/.claude/broke/scratch/lb_<lane>/`).

[Dec 12, 2026, lane 70620: 1909 ran on Oct 23; see the bracket under the Status line.]

[Dec 12, 2026, lane 70620: the `~/.claude/broke/scratch/lb_<lane>/` folders, `lb_1908/` and
`lb_1910/counterexample.sql` among them, no longer exist; each lane's outcome text survives in
`~/.claude/broke/scratch/lazyboy_store/OUTCOMES.md`.]

### Outcome (lane 1908, 2026-10-20, 4.5 days after the cutover)

**The program is closed.** R1, R2, R5 and R6 are met (R1 on the median run; one cold run of eight sits 0.4 ms over its p50 bar). R3 is met on the one first visit there is and
unmeasured on repeat visits: Rem opened Home twice after the cutover, both on Oct 18. R4 is met for
writes and for reads at the use actually seen, and **missed on the heavy-day read projection**
(about 61% of the free plan against the 50% bar). Lane 1909 (archive and drop the Zenbook's stale
core tables) is still queued, gated to Oct 23 5:03 AM by the 1903 marker's age; nothing else of the
program is open. Evidence: `~/.claude/broke/scratch/lb_1908/` (NOTES.md, bench.log, q/r3.out, vd.out).

[Dec 12, 2026, lane 70620: 1909 ran on Oct 23; see the bracket under the Status line.]

| R | bar | measured (n, command) | verdict |
|---|---|---|---|
| R1 | p50 ≤ 8.7 ms (⅓ of 1902's 26.2), p95 ≤ 100 ms; target 15 / 50 | `/api/cron/store-bench`, core `SELECT 1` n=30, iad1 → `lazyboy-remtbkv.aws-us-east-1.turso.io`, three runs Oct 20: 7:15 PM 4.5 / 12.8 (cold), 8:16 PM 4.5 / 14.3, 9:16 PM 9.1 / 44.8 (cold); 0 failures. A fourth at 9:16 PM: 6.7 / 14.6. With 1903's five (3:50-5:03 AM, 3.3-4.3 / 9.6-29.1) the p50 runs 3.3-9.1 ms across 3:50 AM-9:16 PM, against the Zenbook's 25.9-29.2 | met on the median run (4.5 ms, about 1/6 of the baseline); one run of eight (9:16 PM, cold) is 0.4 ms over the p50 bar; every run inside the 15 / 50 ms target |
| R2 | ≤ +50 ms, no failures, Zenbook frozen | 1903's fault injection (meter SIGSTOPped: core p50 3.7/3.4 ms, syncs ok). Not re-injected. Since then only multi-user Phase 1 (`4b44cf0`) changed the store path; its suites keep `tests/telemetry-down.test.ts` and `tests/metrics-route.test.ts`, green at `4b44cf0` (vitest 1,652/1,652). Telemetry bench today: p50 28.7, p95 98.5 ms, 0/10 failures | met |
| R3 | search ≤ 300 ms after first paint (repeat visit), ≤ 2 s (first visit) | `client_metrics`, Home opens (below): 22 before, 2 after | first visit met (n=1); repeat visit unmeasured (n=1, no first paint recorded) |
| R4 | heavy day: ≤ 250M reads, ≤ 1M writes a month | `turso plan show` + Turso's usage API per day (below) | writes met (2.2%); reads at actual use met (28% for a full month); **heavy day missed: ~304M (61%), over by ~54M** |
| R5 | no play lost or changed | backstop recorder vs Turso, last 72 h: 468 = 468, 0 missing either way (since `T_snap`: 627 = 627). `verify-derived.mjs --user` (read-only) on Turso: `ctx_orphan` OK (22,876 plays), `unique_song_count` OK; `skipped` 781 of 15,347 (the same 781 as 1903/1911), `alltime_stats` 3 plays apart (14,823 vs 14,820; 2 at 1911) | met for the move; the two red checks predate it and wait on Rem (open items) |
| R6 | nothing new alerts or bills | Turso `starter`, overages disabled; this lane created nothing | held |

**R3, Home opens.** One `user_id` in `client_metrics` (Rem's), so every row is his. Before = 30
days to 07:52 UTC Oct 16; the table holds rows from Sep 21 on (the daily 30-day prune). Per open,
ms since the view began; "hard loads" are opens with a `ttfb` (soft navigations report
data-rendered ~1 ms).

| | before, hard loads (12 of 22 opens) | after (2 opens, both hard loads) |
|---|---|---|
| `fcp` | n=11, p50 2,160, p95 18,385 | n=1: 904 (open 1); none on open 2 |
| `data-rendered` | n=12, p50 2,455, p95 20,040 | n=2: 1,098, 2,493 |
| `history-ready` | n=11, p50 5,755, p95 49,429 | n=2: 2,664, 4,772 |
| `index-idb` | n=0 (did not exist) | n=1: 2,536 (open 2) |
| search ready − `fcp` | n=10, p50 3,044, p95 31,044 | n=1: 1,760 (open 1) |

Open 1 (Oct 18, 3:20 AM) was a first visit for the cache: Phase 1 keyed the IndexedDB copy by the
uid, so nothing was stored. Search was ready 1,760 ms after first paint, under the 2 s bar. Open 2
(5:18 AM) was a repeat visit: the stored copy answered 43 ms after the song list rendered and 2.2 s
before the network copy, but the browser reported no `fcp`, so the 300 ms bar cannot be read. A
list at 2.5 s after a 198 ms `ttfb` fits a tab opened in the background, where web-vitals reports
no first paint. The before side carries the Oct 12 stall open (fcp 18,385, history-ready 49,429). To
close R3, Rem has to use the app more: /usage's Home story lists `index-idb` per open. No lane can
produce opens (no Spotify session headless). Both after-opens logged React error #418 (a hydration
text mismatch). Every hard load since Sep 21 logs it too, so the move did not cause it.

**R4, reads and writes on Turso** (`lazyboy`; usage API `GET /v1/organizations/…/databases/lazyboy/usage`
per UTC day; `turso plan show` at 7:17 PM Oct 20: 25.3M read (5%), 0.1M written (1%), resets Nov 1 00:00 UTC):

| UTC day | rows read | rows written | meter (telemetry) read / written |
|---|---|---|---|
| Oct 16 (from 07:45Z; import, verification, lanes' runs) | 7,260,239 | 28,122 | 7,940,350 / 58,548 (core traffic before the flip) |
| Oct 17 | 4,769,508 | 6,380 | 4,446 / 5,166 |
| Oct 18 | 4,780,251 | 6,981 | 4,460 / 6,250 |
| Oct 19 | 4,194,528 | 5,971 | 4,005 / 5,441 |
| Oct 20 (to 23:17Z) | 4,300,312 | 4,973 | 7,278 / 5,434 (~3,100 of the reads are this lane's queries) |
| month to date | 25,304,838 | 52,427 | |

- At the use seen (mean of Oct 17-19, 4.58M a day): October ends near 75.8M (15%; only 16 days on
  Turso), and a full month at that rate is 142M (28%). Writes: the heaviest full day (6,981) × 31 =
  216K (2.2% of 10M). The telemetry tables write ~5-6K rows a day on the Zenbook, off Turso's quota.
- The heavy day, per §2: the ledger's busiest `sync_tick_landed` day is Aug 25 (290 landed ticks;
  Oct 8 had 255; the busiest since the cutover is Oct 18, 132). The read that grows with it is the
  all-time recompute's plays scan, measured today on Turso at **53,570 rows** per run (`rows_read` in
  the hrana response, 15,347 non-backfill plays of 22,876). It is gated to once per 10 min, so a day
  holds at most 144 runs. Turso's day total minus the ledger's modeled non-recompute reads puts Oct
  17-19 at 61-68 runs for 104-132 landed ticks (51-66%; an inference, since nothing logs the runs).
  At that ratio a 290-tick day reaches the 144 cap. Heavy day = Oct 18 (4.78M, ~67 runs) + 77 runs ×
  53,570 = **8.90M**, × 31 = 276M (55%). Growth: 122 plays a day (856 in Oct 13-19) × 3.49 rows a
  play adds ~426 rows a run each day, ~61K a day at 144 runs, 28.5M over a 31-day month. Total
  **~304M (61%)**, against the 250M bar: **over by ~54M**. That is still ~195M under the plan's 500M,
  and with overages disabled a breach blocks reads instead of billing.
- What would close it (not queued; Rem's call): a 20-minute gate (`ALLTIME_RECOMPUTE_MIN_MS`, 72
  runs a day at most) puts the heavy month near 171M (34%). The incremental all-time accumulator
  that `read-costs.ts` names as the queued lever takes the scan out of the read budget (~40M).
  [Dec 12, 2026, lane 70620: `ALLTIME_RECOMPUTE_MIN_MS` was removed in 751e0498 (Oct 16, before this outcome was
  written). The gate is `ALLTIME_GATE_MS[mode]` in src/lib/budget/modes.ts: 10 minutes in normal mode and 30 in
  economy and freeze, so the 144-run ceiling above holds in normal mode and a 20-minute gate means changing its
  `normal` entry.]
- Settled on the way (§9's backup-cost question): Turso charges a whole-table `count(*)` by pages,
  not rows. `SELECT count(*) FROM plays` read 208 rows for 22,876 plays, so the nightly backup's
  source counts cost a few hundred rows. A `count(*)` with a WHERE clause is charged per row.

**1905, phase E build (Oct 16, 5:04-5:16 AM).** Branch `search-idb`, six commits on `7aeb438`:
`src/lib/search-cache.ts` (records keyed `[userKey, epoch, kind, segment, version, shape]` behind a
`SearchKV` interface, the network path's validators, silent misses on any storage failure, 18 tests);
Home reads both halves on mount and marks `lb:index-idb` when the stored set beat the network; the
stored copy feeds search only, never the day list; the sign-out form clears the store; `index-idb`
in `SUMMARY_EVENTS` and on /usage. Payload sizes from the live store: library 808 KB (gzip 284 KB),
history 1.80 MB (gzip 616 KB). Each half is written in its own transaction (both in one took 22 ms
at 4x CPU throttle, over a frame).

**1906, phase E review and deploy (Oct 16, 5:16-6:27 AM; cut off 5:30-6:10 by the seat's window).**
Deployed `4577215` (lazy-pgqyyvdbn, Ready 6:25 AM). Two defects fixed test-first: a payload landing
after the sign-out clear was stored again (9f647c4), and a late IndexedDB read could replace a
fresher patched set (8132e41). A headless-Chromium harness running the real `den-home.tsx` (19
scenarios: other user's key, old shape, failed validators, every storage failure, races) green at
the deploy; four of five mutants caught; the survivor (stored history fed to the day list) rests on
reading the two `setHistory` call sites.

**1910b, orphan pass re-scoped (Oct 16, 8:39-8:54 AM).** The pass now scopes to the playlist ids the
purge deleted (`DELETE … RETURNING playlist_id`), plus scoped heals in `removeCachedPlaylistTrack` and
on a track's name or artist change; the identity-first `ORPHAN_PREDICATE` shipped with a 10-case
known-answer test. No write path runs the unscoped pass any more.

**1911, review and deploy of L10 (Oct 16, 8:54-9:16 AM).** Deployed `1eac835` (lazy-2j1pqaxer).
11 mutants, all killed (three only by this lane's new tests). On the 09:44Z backup copy: old and new
predicates agree on every play (1,208 orphans each); twelve write-path steps leave scoped flags equal
to a full pass on every play. Rows read through sqld: unscoped pass with the old predicate 5,228,001,
identity-first 75,936; a scoped pass 7-11,469. Marker `.blocked` only on verify-derived's
`skipped`/`alltime_stats` red, which waits on Rem. The orphan pass's ledger rows since: one
`orphan_purge_pass` on Oct 16 (47,497 modeled) and one on Oct 20 (1,252); no `orphan_full_pass`
after Oct 16.

**Where it stood after lane 1904 (2026-10-16; superseded by the Outcome above).** Production runs on Turso `lazyboy` since 07:52 UTC; the three log
tables stay on the Zenbook; the meter's core fence is on; both stores are backed up nightly and a
restore was tested. R1, R2 and R5's move checks are met; R3 waits on lanes 1905-1906 and 1908; R4
on 1908's heavy-day projection; R6 holds (nothing alerts, nothing bills).

| R | result |
|---|---|
| R1 | met: core `SELECT 1` p50 3.3-4.3 ms, p95 9.6-29.1 ms over five runs (3:50-5:03 AM ET Oct 16) against the Zenbook's 25.9-29.2 / 37.3-90.5 (three runs, 10 PM Oct 15); bar p50 ≤ 8.7 ms, p95 ≤ 100 ms. All runs fell in two nights, not "three different hours"; 1908's daytime use is the check |
| R2 | met: meter SIGSTOPped 2 min; core bench p50 3.7/3.4 ms, syncs 368/503/451 ms all ok (spread 364-482), telemetry bench 10/10 failures at the 4 s timeout, queued telemetry landed after CONT |
| R3 | open (lanes 1905-1906, 1908) |
| R4 | open (1908). Guard reads `lazyboy` (below) |
| R5 | met for the move (counts, max(played_at), 20+20 rows column by column, meta key set, tokens newest on Turso, no missed plays). `verify-derived.mjs` is red identically on Turso, the snapshot and the live Zenbook: the store was already out of step (skip re-rule `scripts/migrate-skip-rule.mjs --apply` not run; the daily heal never ran before Oct 16) |
| R6 | held |

**2013, contract edits (Oct 15).** Multi-user PLAN §10.2's eight edits and its lane notes went into
sections 3, 6, 8, 9 and 10 and the lane briefs (`d3ac1f7`). Left over then and done by 1904 below:
GOTCHAS "Deployment skew" Hobby note.

**1901, phase A build (Oct 15, 9:24-9:41 PM).** Branch `store-split`, nine commits; gates green
(vitest 594/594, store-diff, build-skew, ledger, meter fence). §6.3 proof by a per-function census of
`db.ts`. R2's unit tests: with the telemetry fetch hanging or rejecting, a sync plus the Home payload
read finish under 1.5 s; awaiting one `ledgerAdd` fails it at 4,007 ms. Held: `/api/cron/daily` does
not re-enable the cron-job.org job (it holds the pre-Aug-10 secret; re-enabling buys a daily
"disabled" e-mail, R6) and `src/lib/cronjob.ts` is deleted; the Vercel `CRONJOB_*` variables are
untouched (burn review Z2 stays Rem's).

**1902, review and deploy (Oct 15, 9:44-11:00 PM).** `origin/main` = `7aeb438`, telemetry env set
for Production and Preview, meter with the fence deployed (fence off), R1 baseline above. Review:
independent census, every user-path telemetry call `void`/`.catch`, same-store fallback identical,
/usage with telemetry hanging renders core sections in 4 s; fence classifier checked on all 112
`db.ts` statements and on nine request shapes against the live meter. Two surviving mutants got tests
(`cronAuthorized` failing open, the 15 s default). Defect fixed: `tests/setup.ts` did not clear
`TELEMETRY_*`, so `npm test` from a shell with `.env.local` would have written log rows to the real
Zenbook (bb66329). The rebase is blocked by the destructive-git guard, so lanes merge `origin/main`.

**1907, Funnel certificate (Oct 16, 1:16-1:23 AM).** Tailscale 1.102.2 → 1.104.1 still got ACME 409
`alreadyReplaced`; the cached cert moved aside and `tailscale cert` ordered a fresh one (dns-01):
`notAfter` Jan 14 2027 04:21 UTC. Store queries through the Funnel stayed 200 throughout. Root cause of
the 409 (an orphaned replacement order for the old serial) not diagnosed; check
`journalctl -u tailscaled | grep cert` around the December renewal.

**1903, cutover (Oct 16, 3:34-5:04 AM).** `T_snap` 07:45:50Z; freeze 13 min 52 s. Snapshot: plays
22,249 · tracks 15,872 · playlists 115 · playlist_tracks 7,482 · contexts 118 · meta 245 ·
saved_tracks 49. `turso db create --from-file` refused a DELETE-journal file; switched to WAL and
imported. Production `TURSO_*` flipped (`--force` split the shared Production+Preview variable;
Preview's `TURSO_*` then removed); new deployment `lazy-9y66pvoa2` (redeploy of 7aeb438). Fence on
07:50:03Z; 30 min later zero 503s and zero core statements at the meter. The 2-min timer needed one
manual start to re-arm. `.env.local` points core at Turso, telemetry at the Zenbook. Findings:
cron-tick telemetry mostly stopped landing after the flip (below); `meta.last_sync` moves only at the
hourly harvest when nothing plays (idle ticks return first).

**1910, orphan-pass scoping (Oct 16, 5:04-5:07 AM): blocked.** The premise that only plays naming an
added or removed playlist can flip is false: the rewrite's purge also deletes cached rows of a
playlist absent from both lists (reachable via `/playlists/[id]` by URL, Resume's cold fetch, or a
resync racing a library sync), so a pass scoped to added ∪ removed leaves a stale orphan flag
(`lb_1910/counterexample.sql`). Proposed re-brief: scope to the ids the purge deleted
(`DELETE … RETURNING playlist_id`). The identity-first predicate half does not depend on this.

**1904, aftercare (Oct 16, 5:04-5:30 AM).** Backups: `~/lazyboy-backup/backup.py` rewritten in §9's
shape (quota-forensic/BRIDGE.md, "The nightly snapshot"): `TURSO_DBS = [("lazyboy", 60)]` via
`/dump` (served to a read-only database token: HTTP 200, 7.3 MB, ends `COMMIT;`), the Zenbook file,
and `backstop.db`, each pruned first, token and lock rows stripped and `VACUUM`ed before gzip; 132
leftover `-wal`/`-shm` files removed. Run by hand 09:07 UTC, all three ok and uploaded. Restore drill
from OneDrive: integrity ok, seven tables equal to Turso's live counts, `meta` 243 vs 245 (the two
token rows), no `refreshToken` in the file. Quota: `TURSO_DATABASE_NAME` is in Production; a manual
`/api/cron/usage-check` (09:08 UTC) returned 200 with rows_read 5,209,457 (1.0%) and 24 written,
exactly `lazyboy`'s own usage endpoint figures. `/api/cron/daily` ran at 09:19:57 UTC (200) and wrote today's `usage_check` ledger row (calls 2 with the manual call) and a second `_platform_error` for Oct 15. `CRONJOB_API_KEY` is sensitive and
does not pull, so the cron-job.org job's state is unknown. Docs: BRIDGE, READ_QUOTA, GOTCHAS,
CLAUDE.md, QUEUE ticks. The STAT watcher LaunchAgent is retired.

Open items found on the way (both in `.claude/QUEUE.md`, self-startable):
- The usage-check reconciliation never reads a number: `fetchPlatformDayUsage` expects
  `database.total` or a map in `database.instances`, the endpoint returns top-level `total`,
  `database.usage` and an array of `{uuid, usage}`, so every day records `_platform_error`
  (READ_QUOTA.md, "The reconciliation").
  [Dec 11, 2026: still open on local main 058c10e; the parser fix 5d26dda is on the unmerged branch fix/2963_lb_usage_check_turso_shape.]
  [Dec 11, 2026, later: the parser fix landed on local main as 2b65faef (lane 70563, 5d26dda's change); that landing did not deploy it.]
- Cron-tick telemetry is lost on the separate client: `void logSpotifyRequest`/`ledgerAdd` are
  dropped when the function returns first (`api_log` cron rows 12-17 per 10 min before the flip, 0
  after). Wrap them in `after()` (GOTCHAS, "Two clients").
  [Dec 11, 2026: closed by b07bd6f, Oct 22.]
- Whether Turso charges a `count(*)` per row or per page (§9's backup cost question) is not settled:
  the usage endpoint lags (rows_read sat at 5,209,457 from 09:06 to 09:12 UTC, then read 5,356,811
  at 09:21), and the +147,354 step covers four `/dump` reads (~45,900 rows each if charged per
  row), the count queries, the daily heal and production's own traffic, so it cannot be separated.
  The next days' figures, with one backup a night, can.
  [Dec 11, 2026: settled by lane 1908 in this section's Outcome above: a whole-table `count(*)` is charged by pages.]

Open for Rem, not for a lane:
- Delete the old Turso database `lazy-boy` (August state, 0 B counted)? Nothing reads it after the move.
- The Vercel log capture on the Zenbook has been dead since Aug 9 (invalid token): renew or retire.
- Run `scripts/migrate-skip-rule.mjs --apply` on production (now Turso) so `verify-derived.mjs` can
  go green (R5).
- Does a daily cron-job.org job still call `/api/cron/usage-check`? Its last ledger row before Oct 16
  is Aug 10 and `CRONJOB_API_KEY` does not pull from Vercel, so no lane can read the account. (The
  2-min cron-job.org sync pinger is a separate matter: re-keyed with `CRON_SECRET_EXT` in 11a9518.)
