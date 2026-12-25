# ARCHITECTURE.md

## Layers (strict, top calls down only)

```
┌─────────────────────────────────────────────────────────────┐
│ UI            src/app/**, src/components/**                   │
│               Server Components fetch via the service layer;  │
│               Client Components call server actions/routes.   │
├─────────────────────────────────────────────────────────────┤
│ Server actions / route handlers                               │
│               src/app/(app)/**/actions.ts, src/app/api/**     │
│               Auth-gated entry points. Own the access token.  │
├─────────────────────────────────────────────────────────────┤
│ Service layer  src/lib/spotify/                               │
│   client.ts    fetch wrapper: auth header, pagination,        │
│                429/Retry-After backoff, batching              │
│   resources.ts typed calls (playlists, tracks, player, users) │
│   domain.ts    PURE logic (dedupe/merge/subtract/intersect)   │
│   types.ts     Track + Spotify response types                 │
├─────────────────────────────────────────────────────────────┤
│ Auth          src/lib/auth.ts  (Auth.js + token refresh)      │
│ Tasks         src/lib/tasks/   (background job registry)      │
└─────────────────────────────────────────────────────────────┘
```

Rule: a layer may only import from layers below it. UI never imports `client.ts` directly for
Spotify HTTP — it goes through `resources.ts`. `domain.ts` imports nothing app-specific.

## Auth & tokens

- Auth.js v5 (`next-auth@beta`) with the built-in Spotify provider.
- Scopes (ported from the prototype) requested at sign-in — see `src/lib/auth.ts`.
- **The session names its user** (multi-user Phase 1, `docs/multi-user/PHASE1.md`): sign-in
  puts a uid (`OWNER_UID` in Phase 1), a session epoch and `auth_time` on the cookie, and every
  later request runs the identity check (`src/lib/identity.ts`) before anything is read.
  `requireUser()` (`src/lib/require-user.ts`) turns its answer into each entry point's: the
  branded `Uid`, a refusal (redirect, 401 with the signed-out marker, `{ ok: false }`), or a
  retryable "unavailable". It is the only source of a uid for a request.
- The Spotify **access/refresh tokens live in the DB**: the user's `user_tokens` row in the
  app database, encrypted under `TOKEN_KEYS` (multi-user Phase 2; `src/lib/token-store-app.ts`,
  read through `src/lib/token-core.ts`, keyed by uid), the single source of truth. The JWT
  cookie never carries them: a sign-in that cannot write its row fails visibly. Rem's old
  plaintext `meta.spotify_tokens` row stays a week after the move, as the rollback's copy
  (`src/lib/token-move.ts`).
- The `jwt` callback refreshes the access token when it's within ~1 min of expiry, using
  `POST https://accounts.spotify.com/api/token` (grant_type=refresh_token). On failure it
  marks the session with `error: "RefreshAccessTokenError"` so the UI can prompt re-login.
- **Refresh is coordinated**, not duplicated: an in-process lock (`refreshShared`) collapses
  concurrent refreshes within one instance, and a cross-instance DB mutex
  (`acquireLock`/`releaseLock` on the `meta` table) stops separate serverless instances from
  racing Spotify's *rotating* refresh token into `invalid_grant`. Losers poll the DB and
  accept any **fresh** token (Spotify doesn't always rotate the refresh token, so "did it
  change" is the wrong signal). The lock is owner-tokened: `acquireLock` returns a token
  that `releaseLock` requires, so a holder that overran its TTL can't free a lock someone
  else has since taken.
- `session` callback exposes `session.uid`, `session.admin`, `session.idUnavailable` (the identity
  check could not run) and `session.error`, never a token.
  `spotifyAccessTokenFor(uid)` reads the request's token after the gate;
  `getValidAccessTokenFor(uid)` is the session-less accessor for background jobs (cron, tasks) —
  it reuses the same DB tokens and shared lock, so request and background refreshes coordinate.
  Both return the token with its owner (`{ uid, accessToken }`).
- This is the single place tokens are minted/refreshed — fixes the prototype's scattered
  `_ensure_token()` calls.

## Route protection

No middleware/proxy. Every page, layout, route handler and server action that reads user data
calls `requireUser()` (`requirePageUser`, `requireRouteUser`, `requireActionUser`) before its
first read; a layout is not a gate, because Next renders it in parallel with its page
(SECURITY.md). The census in `tests/isolation/entry-points.test.ts` and the authorization map
(`docs/multi-user/AUTHZ.md`, every entry point against every principal) fail on a new entry
point nobody accounted for.

A server action or route that changes something calls `requireTabUser(pageUid)` or
`requireRouteTabUser(req)` instead (`src/lib/tab-user.ts`): the same gate, plus a refusal when
the page was rendered for someone else (SECURITY.md).

## Getting an authed Spotify client

```ts
// in a Server Component / action / route handler, after the gate
const { uid } = await requirePageUser()       // or requireTabUser / requireRouteUser
const sp = await getSpotify(uid)              // src/lib/session — redirects when the token row is gone
const playlists = await sp.myPlaylists()

// or bind a client to an explicit token (e.g. a background task's refreshing getter):
const sp = spotifyClient(uid, token)          // src/lib/spotify
```

`spotifyClient(uid, token)` returns a `Service` made for that user. Nothing below the action
layer reads the session directly.

`token` is a `TokenSource` — the request's token (`{ uid, accessToken }`, fresh for the
request's lifetime) **or** a getter returning one. Interactive callers pass the token;
**background tasks pass a getter** (`refreshingToken(uid)` in `actions.ts`) so a run that
outlives the ~1 h token refreshes mid-flight instead of dying on a 401. See *Background tasks*.
Every token must name the client's user: one naming anyone else is refused before the request
leaves (`TokenOwnerError`, and an isolation event), and every call's `api_log` row carries the
user.

## Background tasks (clean playlist)

- `src/lib/tasks/registry.ts` exposes `createTask`, `getTaskFor`, `updateTask`, `runTask` and
  `taskDone` over an in-memory `Map<string, Task>`. A `Task` carries `status` (`queued|running|done|error`),
  `processed`, `total`, `result`, `error`.
- The clean action starts the work (not awaited), returns a `taskId`. The client polls
  `GET /api/tasks/[id]` until `done|error`.
- Long tasks (`reconcileClean`, `syncLibrary`) get a **refreshing token getter**, not a fixed
  string, so the access token is renewed across a multi-minute run.
- `createTask` runs a TTL sweep that evicts `done|error` tasks older than 10 min, so a
  long-lived process doesn't accumulate finished tasks.
- **Extension seam:** swap the Map for Redis/DB to make tasks survive refresh / multi-instance
  (ROADMAP Phase 3). The registry interface stays the same.
- **Serverless caveat:** the store is a per-instance `globalThis` Map. On a multi-instance host
  (e.g. Vercel), the instance that polls `/api/tasks/[id]` may not be the one that ran the
  task, so progress can 404 — fine for local/single-instance use; the Redis/DB swap is what
  makes it production-safe. The same per-instance limit applies to the Spotify client's
  ordinary 429 cooldown (module-scoped); a ban longer than `HARD_BAN_S` is also written to the
  admin database's `meta.spotify_cooldown_until`, which the history sync and the library scan
  check before calling Spotify. Each task records its owner, and `getTaskFor(id, uid)`
  answers another user's task as missing. See `docs/GOTCHAS.md`.

## Data fetching & caching

- Cache Components are **not** enabled. All data is user-specific and fetched per request in
  Server Components. After a mutation, server actions call `revalidatePath(...)`.
- We rely on Server Components for reads so the access token never reaches the browser.

## Why these choices

- **Auth.js over hand-rolled OAuth:** secure cookie/CSRF/refresh handling built in; the
  prototype's bugs were largely token/session plumbing.
- **Pure domain layer:** the dedupe/clean/compare logic is the actual product value; isolating
  it makes it correct and testable independent of Spotify.
- **Service layer chokepoint:** one place to handle Spotify's rate limits and pagination,
  which were the prototype's top operational pain.

## Listen-history store (`src/lib/db.ts`)

A second data layer, independent of Spotify: **libSQL** (`@libsql/client`), a database per
user. Rem's, `lazyboy`, is on Turso after the store migration's cutover (STORE_MIGRATION.md);
before it, a **self-hosted `sqld`** on the Zenbook, reached from Vercel over a Tailscale Funnel.
`TURSO_DATABASE_URL` + `TURSO_AUTH_TOKEN` point at it (the names are historical — they
carried Turso Cloud until 2026-08-08); with both unset it falls back to a local SQLite
file (`data/listens.db`, gitignored). Tables: `tracks`, `plays` (deduped on
`played_at`), `contexts` (resolved playlist/album names), `meta`. Server-only
(`import "server-only"`). **Every function is async** (the DB is over the network).

- **Sync core**: the cron tick (`sync/tick.ts`, multi-user PLAN §7.2) and each user's step
  (`sync/step.ts`). A harvest (`sync/history.ts`, `recordRecentPlays`) pulls
  `/me/player/recently-played`, records new plays (deduped on `played_at`), resolves new
  playback contexts to names. **Why polling, not a webhook:** Spotify's recently-played
  endpoint returns only the **last 50 plays** and can't page back further, so completeness
  depends on polling often enough that <50 plays accumulate between runs (50 ≈ 3h of nonstop
  listening). There is **no manual sync button** — it's all automatic. Two pingers call
  `GET /api/cron/sync`: the Zenbook's user timer `lazyboy-cron-sync.timer`
  (`~/lazyboy-cron/ping.sh`, even minutes, `CRON_SECRET`) and cron-job.org (odd minutes,
  `CRON_SECRET_EXT`); a daily **Vercel Cron** (`vercel.json`, 07:00 UTC, `CRON_SECRET`) is the
  backstop. One tick per 45 s whoever calls (`app_meta.tick_at`), so with both pingers alive
  the app ticks every minute and each user is still probed every 2 minutes. A tick claims every
  due user (`sync_state` in the app database, a 50-s lease), and runs each one's step under a
  15-s deadline: their token, a `/me/player` probe (what it saw lives in their `meta.probe`,
  written only on change), and a harvest only when the policy says so (`harvest-policy.ts`: a
  track change, the session tail and one retry ~5 min later, 25 changes, the hourly backstop
  (which still fires when the probe itself fails), the open app's catch-up; never within a
  minute of the last harvest; each tagged `harvest:<trigger>` in `api_log.source`), each send
  counted for the brake first (`brake.ts`, inert until Phase 4a). Then at most one library
  rescan, the daily chores when `daily_at` is over 26 h old, and the reply within 20 s; the
  rest finishes in `after()`. The Zenbook hears each step's code (the admin's with its trigger
  and count); cron-job.org hears `{"ok":true}` at once, its tick after the reply. The open app
  (`SyncOnLoad` → `POST /api/sync`) runs the same step under the same lease: a load or a
  return to the tab probes and harvests a change the cron has not, and the 2-minute timer
  stands in only when no tick has run in 5 minutes. `refreshHistoryAction` only re-reads the
  store. The daily chores have their own route and cron entry, `/api/cron/daily` at 09:00 UTC
  (Routes, below). The Zenbook's root-level `lazyboy-sync.timer` (stale since 07-01) still 401s
  until Rem removes it — burn lazyboy-review 2026-10-03, Z1. The open app's timer asks every
  2 min in normal mode and 5 in economy and freeze (the interval each reply carries,
  `sync-interval.ts`). `CRON_SECRET_EXT` opens `/api/cron/sync` and `/api/cron/health`
  (`cronCaller`) and nothing else; `CRON_SECRET` opens every cron route.
  (A GitHub Actions cron drove this initially but was removed: GitHub schedules best-effort
  and stretched to multi-hour gaps, losing plays against the 50-play window.)
- Reads: Home's first paint is `getHomePayload()` — one indexed `meta` row holding the day
  strip, the all-time totals and the opening day's tracks, built on the write path. The day
  cards and the search box then run in the browser against the history payload;
  `getDailyStats` / `getPlaysByDay` / `searchHistory` remain as the server-side path for a
  cold store, an extended strip, and the fallback while the payload loads. On a repeat visit
  the search box answers before the network does, from the browser's IndexedDB copy of both
  payloads (`lib/search-cache.ts`, STORE_MIGRATION §10); the day list waits for the network copy.
  [Dec 18, 2026, P3 on local `main` only, not deployed (multi-user PLAN §9.1-9.2, lanes 71483-71487): the history
  payload is monthly segments plus a `catalog` segment, each its own `userCache` entry keyed by its version in
  `meta.seg_seq:<segment>`. Home's server render reads the manifest (every segment's version and play count, one
  `meta` range read) beside the Home payload, and the browser requests the segments its IndexedDB copy lacks at
  mount, parsing and merging them in an idle callback (`SegmentHistory`, `lib/search-pair.ts`). When every listed
  segment is held, stored or fetched, the merge also feeds the day list, which builds only the selected day
  (`buildDay`); `history-ready` waits for the history half alone. A failed manifest read falls back to the single
  body.]
- **Derived stats, search & resume:** "listened" time is computed per play (the gap since the
  previous play, because `played_at` is when a play ENDED; capped at the song length; under
  5 s counts as zero; a play after an idle stretch is assumed to have run in full) — Spotify
  reports *when* a play ended, never *how long* it ran (`src/lib/skip-rule.ts`). Whole-table
  totals (`alltime_stats`) are cached in `meta` and recomputed on write; per-day totals compute
  live. [Dec 18, 2026, P2 on local `main` only, not deployed (multi-user PLAN §8.3, lanes 71480-71482, 71490,
  71492): each real play's listened time is stored in `plays.listened_ms` (NULL = not yet ruled, set and cleared
  with `skipped`), and the totals advance in SQL in `recordPlays`' write batch over the plays past
  `alltime_stats.throughId`; a write that re-opens verdicts sets `meta.alltime_dirty`, and the next pass
  recomputes from the stored columns with no `tracks` probe. The daily heal records a difference in
  `meta.alltime_drift`.] **Resume** (`resumePlaylistAction`) picks up where you left off, matching plays to
  playlist positions by id then by `(name, artist)`. New `db.ts` queries follow the
  conventions in that file's header (drive joins from the indexed hot table; cache aggregates
  on write; do gap math in JS, not SQL window functions). Details in `docs/GOTCHAS.md`.
- **Verifying the derived values.** `alltime_stats`, `unique_song_count` and `plays.ctx_orphan`
  are caches kept fresh by hand-maintained invalidation, so they can silently drift from the
  source rows. `node --env-file=.env.local scripts/verify-derived.mjs` recomputes all three from
  source against the primary (`--user <OWNER_UID>` required) and exits 1 with the named diff when a stored value disagrees
  (read-only; `--demo` injects and restores a deliberate corruption to show it actually fails).
  [Dec 18, 2026, P2 on local `main`: it also checks every real play's `listened_ms` against the chain (a pending
  NULL is a FAIL) and `SUM(listened_ms)` against `alltime_stats.durationMs`; `scripts/fill-listened-ms.mjs`
  writes the column once (PLAN §11.3).]
- **A database per user, reached only through `forUser(uid)`** (multi-user PLAN §4, §6.2 layer
  3). Every per-user function in `db.ts` takes the user's database as its first argument and
  none is exported; `forUser(uid)` binds them (a `UserStore`), so a call that forgets the user
  does not compile (static check S3 holds db.ts's exports to a reviewed list). Phase 1 maps one
  uid, `OWNER_UID`, to `lazyboy` (`TURSO_DATABASE_URL`); every other db_name comes from
  `STORE_URL_TEMPLATE` with `{db}`, and an unknown uid throws, never falling back to Rem's URL.
  The first open of a database for a uid in a process reads `owner_uid`, `schema_version`,
  `min_reader` and `store_epoch` in one statement batched with the first read: a wrong owner
  is refused (and recorded as an isolation event), a newer `min_reader` refuses, and a schema
  behind by additive steps is applied only by production code or on a local file. The seven
  cached reads ride `userCache` (`src/lib/user-cache.ts`: the uid and the store epoch in every
  key, the owner stamped on every entry). Scripts that touch a user's data require `--user`
  (`scripts/script-user.mjs`); `scripts/phase1-meta-keys.mjs` writes the four keys.
- **Two clients: user data and telemetry** (`docs/STORE_MIGRATION.md`). A user's database holds
  `tracks`, `plays`, `contexts`, `meta`, `playlists`, `playlist_tracks`, `saved_tracks`. `getTelemetryClient()` holds the six telemetry tables —
  `api_log`, `client_metrics`, `usage_ledger`, `cpu_meter`, `budget_days`, `budget_db_days` — on `TELEMETRY_DATABASE_URL`, with its own init
  (a separate telemetry client never creates core tables, nor the core client telemetry ones)
  and a store fetch of one 4 s attempt. No user path awaits it: its writes are fired with
  `void` or run in `after()` (`/api/metrics`), and `/usage` settles its log sections one by one
  so a dead telemetry store empties those sections, not the page. Unset (or equal to Rem's URL),
  the log tables sit in Rem's database: tests, dev and the pre-migration single store. Its
  `api_log`, `client_metrics` and `cpu_meter` rows carry `user_id` (`-` in `cpu_meter` for no
  user; NULL in `client_metrics`' `server-error` rows, src/instrumentation.ts); `usage_ledger` and
  `budget_days` rows carry none.
- **No replica.** A user's database serves every read, every write and all of its `meta`. The libSQL
  **embedded replica** that used to serve row-scanning reads was switched
  off in production on 2026-08-03 (each cold serverless instance bootstrapped the whole ~17 MB
  copy, burning 77% of Turso's 3 GB/mo syncs quota in three days) and deleted from `db.ts` on
  2026-08-11. What replaced it is not a second client but less reading: Home renders from a
  payload materialized into `meta` on the write path (`rebuildHomePayload`), the day list and
  search filter a payload the browser holds (`/api/search/{library,history}`), and what remains
  are indexed, bounded hits. Scanning reads that survive — the two payload rebuilds, the
  all-time list — run once per content version behind `userCache`, keyed on the user, the
  store epoch and a content version: `meta.library_seq` for the library payload, the slow
  marker (`write_seq` published at most every 10 min, `slowSeq`) for the history payload and
  the all-time list. A payload read with no version runs fresh and caches nothing
  (`getLibraryIndex`, `getHistoryIndex`): a search route's read when its version read fails,
  each time it happens, and `cron/store-bench`'s two history-payload probes on each
  `?store=core` run.
- **The store lived on the Zenbook from 2026-08-08 to 2026-10-16.** Turso's free org
  hard-blocked reads on 2026-08-08 at 102.8% of the month's rows_read; production could render
  nothing, and the emergency bridge became the architecture when Rem chose to keep it: a
  self-hosted `sqld` on the Zenbook (data at `~/lazyboy-sqld/data`, listening on 127.0.0.1 only,
  authenticating an Ed25519-signed JWT), published first through a Cloudflare quick tunnel and
  from 2026-08-10 through a permanent Tailscale Funnel hostname
  (`docs/quota-forensic/BRIDGE.md`), served production, unmetered, with every scanning read 5–8×
  faster than it was on Turso. The price, accepted deliberately then: an apartment machine was a
  production dependency, and a Zenbook off the tailnet left production with no database (the
  backstop recorder meant nothing was lost, but the site was down for the duration). The store
  migration moved Rem's data to Turso `lazyboy` (STORE_MIGRATION.md). Since then the Zenbook's
  sqld holds the telemetry tables and a frozen copy of the old core tables, and the meter's core
  fence answers 503 to any core statement sent there (`ops/zenbook-meter/meter-proxy.mjs`). A
  Zenbook outage now costs telemetry, not the site.
- **The history's loss floor is the Zenbook backstop recorder, not Turso.** Spotify hands
  back only the last ~50 plays, so any window where nothing can write (Turso quota-blocked —
  all four metered dimensions hard-block every query — or plain unreachable) is a permanent
  hole. `~/lazyboy-recorder/` on the Zenbook (`lazyboy-recorder.timer`, every 15 min)
  captures recently-played into its own SQLite file with its own Spotify token chain and
  never touches Turso; `scripts/backfill-from-backstop.mjs` replays what the primary missed
  (verified: byte-identical rows to sync-written ones, idempotent). Adopted the dev token
  chain 2026-08-06 — next local-dev session will hit one forced re-login and mint its own.
- **The quota guard `/api/cron/usage-check` is live again since 2026-10-16**, when the app's
  data moved to Turso `lazyboy`; from 2026-08-08 until then it was DORMANT, and kept for the
  fallback. It reads
  the org's real usage from Turso's platform API and returns 500 when any metered dimension
  reaches or runs ahead of 1.5× the even month pace (or 90% absolute) — while dormant, a check about a
  database production no longer read or wrote. It stayed wired because it is the guard that would have
  to exist on day one of a fallback to Turso, and because its reconciliation half is what
  writes the platform total and the residual into the ledger `/usage` renders. Its logic lives
  in `src/lib/usage-check.ts`; `/api/cron/daily` runs it every day and only records the result
  (the cron-job.org job that called the route has held a stale secret since 2026-08-10). Needs `TURSO_PLATFORM_TOKEN` + `TURSO_ORG`; unconfigured is
  deliberately a 500 — a guard that silently skips is the failure mode it exists to kill.
- **The read-cost ledger outlives the quota it was built for.** `usage_ledger` + `read-costs.ts`
  still charge every named read path its modeled cost on every call, and `/usage` still renders
  it. The quota that made it urgent was gone from 2026-08-08 and is back since 2026-10-16; what
  it measures — which path a cost regression came from — held through both. See `docs/READ_QUOTA.md`.
- **Token refresh coordination:** the `meta` table doubles as a cross-instance mutex
  (`acquireLock`/`releaseLock`, a TTL compare-and-set) so concurrent serverless instances
  don't race Spotify's rotating refresh token into `invalid_grant`. See `src/lib/auth.ts`.
- **User-scoped by database**: each user's rows sit in their own database, reached only through
  `forUser(uid)` (above). Phase 1 maps `OWNER_UID` alone; see `docs/SECURITY.md`.

## Routes (`src/app/api/**`)

- `auth/[...nextauth]` — Auth.js handler.
- `tasks/[id]` — clean-playlist progress polling.
- `playlists/sync` (POST) — one full library scan → DB; client fires it when the store is stale.
- `now-playing` — live "what's playing"; returns `{ playing: null }` when idle (never stale);
  503 when it cannot tell, 429 with Retry-After when rate-limited.
- `sync` (POST) — the open app's step for the session's user (`x-sync: load` on a load or a
  return to the tab, `timer` every 2 min, which acts only when no tick has run in 5 min); also
  writes the browser's offset and IANA zone (`user_tz_offset`, `user_tz`) when they change.
- `metrics` (POST) — the browser's timings → `client_metrics`; 204, 413 over 16 KiB or 50 events.
- `search/library`, `search/history` (GET) — Home's two search payloads; `private, no-store`, the
  uid in the ETag and body.
- `search/h/[segment]` (GET) — one history segment, `?v=<epoch>.<version>&s=<shape>` (P3, local `main` only since
  Dec 18, 2026, and `converge/final`); `private, no-store`, the uid in the body. 400 for a bad key or query, 409 for another build's shape,
  404 for a segment the manifest lacks, 503 when the version cannot be read; a moved version answers the current
  body with `X-Segment-Version`.
- `playlists/[id]/tracks` (POST) — one playlist's snapshot check and re-page.
- `build` (GET) — this deployment's build id; unauthenticated, no DB, fetched with credentials
  omitted.
- `cron/health` (GET) — the hourly health check (cron-job.org); 500 with reasons.
- `cron/sync` (GET) — the tick (Sync core, above). Callers: the Zenbook's timer and cron-job.org,
  a tick a minute between them, and a daily Vercel Cron (07:00 UTC) as the backstop.
  Session-less: each claimed user's own encrypted token (`user_tokens`).
- `cron/daily` (GET) — the daily chores, Vercel Cron at 09:00 UTC (after the Zenbook's ~07:00
  UTC reboot, since the prunes and ledger rows go to the telemetry store on it): all-time heal,
  Home payload rebuild, `api_log` + `client_metrics` prunes, the `played_at` convention check,
  the usage check, the budget record (`runBudgetChore`) (`src/lib/daily-chores.ts`). Each isolated; answers 200 with every chore's
  outcome; notifies nobody. It stamps `app_meta.daily_at`; a cron tick that finds the stamp
  over 26 h old runs the same chores in `after()` under `lock:daily`, so either pinger covers
  a missed Vercel cron.
- `cron/usage-check` (GET) — the Turso quota guard (dormant 2026-08-08 to 2026-10-16) + the ledger reconciliation (see
  the listen-history section; logic in `src/lib/usage-check.ts`); 500 on breach or
  misconfiguration so a calling job's failure e-mail is the alarm.
- `cron/store-bench` (GET) — store round trips from inside a function: `?store=core` (`SELECT 1`
  ×30, a one-key `meta` read ×10, the history payload ×2) or `?store=telemetry` (`SELECT 1` ×10);
  per probe n/p50/p95/max/failures, plus region, store host and cold start. Reads only.

The session routes gate with `requireRouteUser()` (`now-playing` with `requireUser()`): 401
with the signed-out marker on no session, 503 when the identity check cannot run. Two
exceptions: `now-playing` answers a signed-out caller 200 `{ playing: null }`, and `build` is
public. `auth/[...nextauth]` is Auth.js's own handler. The `cron/*` routes take
`Authorization: Bearer $CRON_SECRET` instead (`src/lib/cron-auth.ts`, constant-time,
fail-closed: an unset secret rejects all callers) and no session; `cron/sync` and `cron/health`
also take `Bearer $CRON_SECRET_EXT` (cron-job.org's, `cronCaller`).

## The budget: the CPU meter and the modes (`src/lib/budget/`)

The team is on Vercel Hobby and Turso's free plan, where passing a monthly limit stops every
project on the team for up to 30 days, or every query until the 1st. Active CPU, the Hobby limit
five users are most likely to pass, is not readable by any API on Hobby, so the app measures
itself and backs off before a limit (docs/multi-user/CAPACITY.md §6).

- **The meter** (`request-meter.ts`, `meter.ts`). Each invocation's process CPU
  (`process.cpuUsage()`), wall time and, where the route reports them (`meteredBody`: now-playing
  and the two search payloads), response bytes, keyed by (UTC day, route, uid or `-`). The hooks
  are at the two choke points, `requireUser()` (pages, gated routes, actions) and the cron secret
  check (`cronAuthorized`, `cronCaller`), plus `/api/build`, which meters itself. The route name and one-record-per-request come from
  Next's request scope (`workAsyncStorage`), so the layout's and the page's gates count once. The
  process's CPU before its first metered request is its own `(boot)` row. Counts collect in
  process (on `globalThis`: Next loads a copy of the module per bundle) and flush in `after()`,
  at most once a minute or every 200 invocations, as one batch of upserts into the telemetry
  store's `cpu_meter`; a failed flush keeps its counts for the next. Counts not yet due are not
  left for the instance's next request: one finish at a time holds its `after()` open until they
  are due and flushes them (the trailing flush, lane 7647), so a burst's last minute is written
  even when no request follows, at most one flush more than the due rule. A refused flush, or a
  wait that would end within 10 s of its request's 300 s function limit, still leaves them for
  the next request.
- **The guard** (`budget.ts`, pure). Six dimensions: Vercel Active CPU (4 h), invocations (1M),
  Fast Origin Transfer (10 GB), CDN requests (1M); Turso rows read (500M) and written (10M). Each
  is projected to the end of the UTC month from month-to-date, with the meter's CPU calibration
  (1.0 until lane 05) and a fixed allowance for the team's other projects, and its share of the
  hard limit sets its mode: normal at or under 50%, economy past 60%, freeze past 80%; between
  50% and 60% a dimension keeps its mode, and freeze steps down to economy at 80%. The app's mode
  is the worst dimension's. A dimension whose source did not answer keeps its last mode. A Turso
  dimension also projects month-to-date plus the last 7 days' per-database pace over the time
  left (`projectFromPace`, lane 71767) and takes the higher of the two, so a user who started
  reading mid-month moves the mode within days instead of at the month's mean.
- **The daily record** (`daily.ts`). The daily chores (`/api/cron/daily`, `runBudgetChore`) read
  the meter's month-to-date and Turso's (`fetchOrgUsage`, the usage check's platform read), write
  one `budget_days` row per dimension (telemetry; `/usage` shows the latest day) and the app-wide
  mode to `app_meta.budget_mode` in the app database (the admin's `meta` before Phase 3's turn), which the hot paths read through a
  10-minute per-process memo (`getBudgetMode`, `currentMode`). When the stored mode cannot be
  read, a dimension with neither a measurement nor a last record has no mode: it gets no row and
  takes no part in the app's mode, and a run left with no dimension writes no mode and fails the
  chore. The rows fail soft (a failed write stores none and the outcome says "record not
  stored"); a failed mode write fails the chore. The same chore takes the daily
  reading per database (`db-usage.ts`, lane 71738 row 6): yesterday's rows read and written by
  `lazyboy-app` and by each database a `users` row names (a finished deletion's excepted), from
  Turso's windowed usage endpoint, one `budget_db_days` row each (telemetry; counts only, the
  user's uid in `user_id`, NULL for the app database). Each database's mean over the days it has
  in the last 7 feeds the Turso projections above, and the chore's outcome line names each
  database's rows read a day and that pace's share of a month, heaviest first. A database the
  platform does not answer for is left out of that day.
- **The modes** (`modes.ts`, CAPACITY §6's app-wide column). Now-playing replies carry
  `minPollMs` (0, 30 s, 60 s), a floor under every scheduled poll (`planNextPoll`); `/api/sync`
  replies carry `intervalMs` (2, 5, 5 minutes), which SyncOnLoad's loop and Home's open-tab
  refresh follow (`sync-interval.ts`), and in freeze it syncs nothing; the cron tick's library
  rescans keep the tick's own cadence in normal (30 minutes active, 2.5 hours idle), come at
  least 2 hours apart in economy and not at all in freeze (`maybeRescan`, `TickDeps.budgetMode`);
  the all-time recompute's gate is 10, 30, 30 minutes. In economy and freeze a harvest that lands
  plays no longer rebuilds the Home payload: it writes `meta.home_payload_stale` (a value unique
  per write), and Home's load rebuilds the payload before it paints and deletes the mark it read
  (`getCurrentHomePayload`, `HOME_PAYLOAD_ON_READ`, lane 71738 row 5), so the rebuild's reads come
  once per visit after listening instead of once per harvest. A store with no payload still
  builds it on the harvest, a mark left from economy is honored by the next load in normal, and
  the daily chores' rebuild leaves a mark in place (the next load rebuilds once more).
- **Reporting.** `/usage` shows each dimension's month-to-date, projection, share and mode. The
  hourly health check answers 500 (`budget`) while the stored mode is economy or freeze, and
  (`meter`) when `cpu_meter` has not been written for six hours or ever.

Where this differs from CAPACITY §6 (not yet folded into CAPACITY.md): the thresholds are read as shares of the hard limit (so normal = the room rule); a
`(boot)` row meters cold starts, which §1 estimated at 0.13-1.25 h a month; the other projects'
allowance is also given for CDN requests (105,000, §2.2's "~3,500 others" a day) and origin
transfer (0.6 GB, their Fast Data Transfer in §2.1), and CDN requests are metered invocations ×
1.1 (§2.2); the per-user half of economy (1.5× a fair share) is lane 03's; the search payloads'
hour-old cache and the probe cadences in §6's table are not built here (Phase 3 and lane 03).

## Player simulation

- **Now-playing bar** (`components/now-playing.tsx`, mounted in the `(app)` layout): the
  shared `NowPlayingProvider` (`now-playing-context.tsx`) polls `/api/now-playing` from one
  leader tab (a visible one whenever one exists, except across two windows: a tab already
  visible when the leading window is hidden follows the hidden leader's track-boundary polls
  until it goes 24 s without a fresh state (4 periods of the server's now-playing floor in
  economy and freeze, 120 s and 240 s; finding 70160-1) and the provider's staleness rescue, checked every
  12 s, takes the lead; since lane 72729 the hidden leader marks its relayed states `hidden` and
  announces `leader-hidden` when its tab hides, and a visible follower takes the lead at once,
  so the staleness rescue covers only a leader that went silent; since lane 72731 the new lead
  continues from a state younger than max(15 s, the floor) at that floor, and its first poll waits
  out a relayed backoff, so a handoff in economy and freeze reads Spotify no sooner than the floor), on the schedule in `lib/now-playing-poll.ts`:
  every 6s while playing and visible, ~300 ms after the track's predicted end with a short
  burst if Spotify has not moved yet, every 15s paused or idle, boundaries only while hidden (since lane 72722, Rem's call Q4 A: boundaries plus a
  45 s check while hidden and playing, and in economy and freeze the re-ask that confirms a stop
  runs under the floor; since lane 72729 an answer the route replays from its memo, `memoLeftMs`,
  confirms no stop, and the re-ask waits for the memo to lapse; since lane 72731 the held run
  goes stale EMPTY_STALE_MS after that re-ask was due, not after the hold),
  and Retry-After on a 429 (docs/NOW_PLAYING_LATENCY.md). The bar interpolates the progress
  locally each second between polls. Renders only when there's genuine active playback. No active device → nothing shown.
- **Track right-click menu** (`components/track-context-menu.tsx`; on touch a 500 ms hold on the
  row opens it, `lib/touch-hold.ts`, except on a clipped Home title, where the hold scrolls the
  title; it is placed clear of the finger, a double tap's second tap presses nothing in it, and a
  tap outside only closes it, lane 72784; nor does a tap within 400 ms of friend rows landing late,
  and a double tap on an item reaches nothing beneath it, lane 72788): on a track list's rows
  (`track-list.tsx`), Add to queue / Save to Liked Songs (its toast says "Added to Liked Songs",
  Spotify's wording) / Remove from playlist (the user's own playlists) / Share (copies the track's
  open.spotify.com link); on search and day-list rows (`identity-track-menu.tsx`), Play now / Play
  from <playlist> / Add to queue. Every menu ends with Listen on Spotify, a link to
  `https://open.spotify.com/track/<id>` in a new tab (70992-1; 71779 C2). Via
  `playTrackAction` / `playFromPlaylistAction` / `addToQueueAction` / `saveToLikedAction` /
  `removeFromPlaylistAction`. The playlist page's cover (no button since Rem's Dec 22 ask) and each playlists-grid tile link to
  `https://open.spotify.com/playlist/<id>`, and the header's now-playing chip links to its song on a
  pointer device (lib/spotify-brand.ts).

## Shared client helpers (keep these DRY)

- `lib/format.ts` — duration / listen-time / relative-time / day-label formatting.
- `lib/filter.ts` — `fuzzyFilter` (substring + prefix-priority name search).
- `components/album-thumb.tsx` — album art + music-note fallback.
- `components/sort-menu.tsx` — the "Sort by ▾" dropdown.
- `app/(app)/search-island.tsx` — `SearchIsland`, the bottom-centered search pill.

---

**Related:** [GOTCHAS](GOTCHAS.md) (traps behind these choices) · [CONVENTIONS](CONVENTIONS.md)
(code/theme rules) · [FEATURES](FEATURES.md) (what the operations do) ·
[SECURITY](SECURITY.md) (token handling, pre-prod checklist) · [ROADMAP](ROADMAP.md).
