# CLAUDE.md — Lazy Boy

Project context for AI coding sessions. Read this first. Keep it current.
Role/persona prompts and the Next 16 API notes live in `AGENTS.md`.

**Before debugging, read `docs/GOTCHAS.md`** — hard-won traps (Base UI's broken
primitives, Spotify's `/tracks`→`/items` migration, the `allowedDevOrigins`
hydration trap, Spotify dev-mode 403). It will save you the investigation. Access
the app only at `http://127.0.0.1:3000`.

## What this is

A Next.js web app to manage a user's Spotify library: merge/clean/compare playlists,
save the live queue, mirror liked songs, and (roadmap) friends. No AI features (Rem, Dec 13, 2026). It is a
clean rewrite of a half-finished Flask/Django prototype (`~/projects/old/og spot manager/`, outside the repo). The
original Python core logic in its `PlaylistManager.py` is the reference for
the dedupe/clean/queue-save algorithms — they are re-specified in `docs/FEATURES.md`.

## Stack

- **Next.js 16** (App Router, RSC) + **TypeScript** + **Tailwind v4** + **shadcn/ui**.
- **Auth.js v5 (NextAuth)** with the Spotify provider; access-token refresh in the JWT callback.
- **Spotify Web API** via a typed service layer (`src/lib/spotify/`), never called directly
  from components.
- Dark theme with an amber accent (`#f0a63c`), deliberately not Spotify green: the Developer Policy (effective Jan 7, 2027) bans a Spotify look-alike color scheme. See `docs/CONVENTIONS.md`.

## Where things live

```
src/app/(auth)/          unauthenticated shell: /login (its consent line links the two below),
                         /reconnect (requirePageUser sends a dead Spotify grant here) and
                         /signed-out (where Log out lands)
src/app/(legal)/         /privacy and /terms, public, no session or data reads: the privacy policy
                         and end-user agreement Spotify's Developer Terms §V require. Every line
                         must stay true of the code; change what the app stores, change /privacy
src/app/(app)/           authed shell: layout gates (requirePageUser), renders the uid for the
                         browser (components/user-context.tsx) + owns the chrome (chrome.tsx,
                         den.css skin, now-playing provider); pages bring their own <main>
                         home/ (greeting, action dock, day strip, song table), playlists/,
                         playlists/[id]/, friends/, usage/ (history capture, the budget, per-page
                         load speed, Spotify calls, the recently-played quota, then the
                         rows-read ledger; no nav link)
                         history-actions.ts  Home's listen-history reads, the action dock's data
                         (dockDataAction) + the Spotify sync
src/app/api/auth/        Auth.js route handler (NextAuth catch-all)
src/app/api/tasks/       background-task progress polling endpoint
src/app/api/metrics/     the browser's timings (lib/metrics-client.ts beacon) → client_metrics under the session's uid; 204 whether or not the insert lands, 413 over 16 KiB or 50 events, 401/503 from the gate
src/app/api/playlists/sync  one full library scan → DB, as a background task (the cron tick
                         keeps the store fresh; the client fires this when the store is empty or
                         was last synced over 2 h ago, components/playlists-sync.tsx, and the
                         server skips a store synced within 2 h, lib/playlists-sync.ts; only a
                         cold start is watched to completion)
src/app/api/playlists/[id]/tracks/  one playlist's freshness check: re-pages its tracks into the DB unless the client's snapshot_id and Spotify's match (no snapshot from either side re-pages)
src/app/api/search/       the two payloads Home filters in the browser (gated; private,
                         no-store; the uid in the ETag and as `u` in the body): library/ = every track in a playlist or Liked Songs,
                         history/ = every played track + every play. Both load on idle after
                         Home paints; the history half also feeds the day list, which is
                         grouped out of it client-side instead of fetched per day, and, once
                         it has landed, the All time list (home/memory-rows.ts). The last
                         good body of each sits in IndexedDB (lib/search-cache.ts) with the ETag it was served with, so a repeat
                         visit searches before the network answers, and the next load sends that ETag as If-None-Match: a 304 answers from the copy, a 200 replaces it
                         [Dec 18, 2026, P3, local main only, not deployed: Home now fetches the
                         history as segments from h/ below, at mount; history/ is the fallback when
                         the manifest read fails, and an open tab of an older build keeps using it]
src/app/api/search/h/[segment]/  one history segment (P3, multi-user PLAN §9.1): a UTC month
                         `YYYY-MM` of real plays or `catalog` (every backfill row), as
                         `?v=<epoch>.<version>&s=<shape>`; gated, private, no-store, no ETag (the
                         version in the URL). Home's page reads the manifest (`getHistoryManifest`, the
                         meta `seg_seq:*` rows) beside its payload and fetches what the browser lacks;
                         lib/history-segments.ts holds the wire types, lib/search-pair.ts's
                         SegmentHistory the load
src/app/api/now-playing/ live "what's playing"; 200 null when no track is loaded (nothing, an episode, a local file), there is no active device, or signed out (never stale; a paused track answers 200 with that track and isPlaying false); 503 when it cannot tell (the gate cannot run, a signed-in user's token read fails, Spotify or the store fails), never 200 null, which would finish the current song; 429 with Retry-After when rate-limited; a failed context-name lookup still answers the track
src/app/api/build/       this deployment's build id, unauthenticated, no DB — fetched with
                         credentials omitted so it escapes Vercel's deployment pinning
src/app/api/sync/        on-load listen-history sync (POST; debounced server-side)
src/app/api/cron/sync/   scheduled history sync (the Zenbook's 2-min timer and the cron-job.org
                         job, every 2 min each, at most one tick per 90 s; Vercel cron at
                         07:00 UTC as the last-resort backstop) + the library rescan, self-gated
                         to every 30 min (120 in economy, none in freeze; budget/modes.ts)
src/app/api/cron/daily/  the daily chores (Vercel cron, 09:00 UTC): all-time heal + Home payload
                         rebuild, api_log/client_metrics prunes, the played_at convention check,
                         the usage check, the budget record. Each isolated; answers 200; notifies nobody
src/app/api/cron/usage-check/  Turso quota guard (logic in lib/usage-check.ts): real usage vs
                         month pace, 500 on breach. Its reconciliation feeds /usage; the daily
                         route runs it every day. docs/READ_QUOTA.md
src/app/api/cron/store-bench/  store round-trip timings from a production function (?store=
                         core|telemetry; STORE_MIGRATION R1). All cron routes: lib/cron-auth.ts
src/app/api/cron/health/ the hourly health check (cron-job.org, failure e-mail): the owner's
                         capture, isolation events, the daily stamp, Turso's pace, the budget
                         mode, a quiet CPU meter (lib/health.ts)
src/lib/auth.ts          Auth.js config; the session names a uid (multi-user Phase 1)
src/lib/token-core.ts    Spotify token refresh (centralized), keyed by uid; token-store-owner.ts
                         is Phase 1's store (the owner's meta row)
src/lib/identity.ts      the uid, the branded Uid, the identity check, phase1Owner() (the owner
                         for the session-less paths); session-gate.ts and require-user.ts turn
                         it into each entry point's answer. EVERY entry point gates with
                         require*User() before its first read
src/lib/user-cache.ts    the only caller of unstable_cache (uid + owner stamp); isolation.ts
                         records an event when a check catches a cross-user value
src/lib/session.ts       getSpotify(uid): server-only Spotify client for the gated user
src/lib/user-storage.ts  per-user browser storage names, sign-out clearing, the signed-out 401
src/lib/spotify/         client.ts (fetch+pagination+429/403), resources.ts, domain.ts, types.ts,
                         messages.ts (the user-facing text for Spotify's refusals, FORBIDDEN_PLAYLIST)
src/lib/spotify/service.ts  composes resources.ts + domain.ts into the UI's operations (merge, find duplicates, save queue, compareUser)
src/lib/spotify/index.ts    the layer's public entry: spotifyClient(uid, token, patient, source) → Service
src/lib/spotify/userinfo.ts  sign-in's raw /v1/me read; any non-OK answer (the dev-mode 403 among them) becomes the spotify-not-registered profile
src/lib/tasks/           in-memory task registry (clean-playlist progress); swappable iface
src/lib/db.ts            libSQL store (listen-history + tokens); async; file: fallback in dev.
                         A DATABASE PER USER: forUser(uid) is the only way to a user's data
                         (Phase 1: OWNER_UID -> `lazyboy`, on Turso since 2026-10-16); its
                         first open checks the database's owner_uid and schema version.
                         getTelemetryClient() holds api_log, client_metrics, usage_ledger, cpu_meter and budget_days
                         (sqld on the Zenbook over the Funnel), never awaited on a user path.
                         Unset TELEMETRY_DATABASE_URL = the log tables in Rem's database.
                         docs/multi-user/PHASE1.md, STORE_MIGRATION.md, GOTCHAS.md
                         P2 (local main only): plays.listened_ms, user schema step 2, NULL =
                         pending and set NULL wherever skipped is; meta alltime_stats carries
                         throughId and advances in SQL, alltime_dirty marks it for a recompute,
                         the daily heal writes alltime_drift. P3: meta seg_seq:<YYYY-MM|catalog>
                         = {"v","n"} per history segment, seg_seq_through the last plays.id
                         counted; a write that changes a segment's body moves its v (GOTCHAS.md)
src/lib/store-fetch.ts   the fetch every store query rides: pins accept-encoding to gzip
                         (brotli on the Zenbook's CPU cost the history payload 26s) and owns
                         the retry ladder, rebuilding the Request per attempt (core: 3 x 15 s;
                         telemetry: 1 x 4 s). GOTCHAS.md
src/lib/han-fold.ts      traditional → simplified Han folding for name MATCHING (search,
                         fuzzyFilter). GENERATED by scripts/gen-han-fold.py — GOTCHAS.md
src/lib/read-costs.ts    the MODELED rows-read cost of every named read path + the residual
                         alarm rule; what db.ts's usage_ledger records. docs/READ_QUOTA.md
src/lib/budget/          the Vercel/Turso budget (docs/multi-user/CAPACITY.md §6): request-meter.ts meters each
                         invocation's CPU at requireUser and the cron secret check (and /api/build, which meters itself), flushed to the
                         telemetry store's cpu_meter; budget.ts projects the month per limit and
                         sets normal/economy/freeze; daily.ts records it (the daily chores) and
                         writes meta.budget_mode; modes.ts is what each mode slows; meter.ts sums
                         each invocation until a flush; mode.ts is the hot paths' read of the
                         stored mode (10-min memo; normal when nothing is stored, or when the
                         store cannot be read and this process has no memo; a failed read with
                         a memo answers the memo's mode, freeze included, for 10 more
                         minutes, renewed by each failed read, so a process keeps it
                         through an outage of any length); sync-interval.ts is
                         the open tab's sync cadence from /api/sync's reply. ARCHITECTURE.md
src/lib/build-skew.ts    when a tab running an old bundle reloads itself (debounce/throttle/
                         defer). The unpinned /api/build probe overrules the cheaper
                         now-playing beacon, which a pinned tab can fake. GOTCHAS.md
src/lib/np-change.ts     the np-change beacon (change → render bound per song change, docs/NOW_PLAYING_2S.md on branch plan/0136_nowplay_2s, not on main,
                         §4.1) and playThenShow for in-app plays; handoff.ts is Home's verdict on a
                         finished song (how long it was current, the store's rule)
src/lib/format.ts        duration/time/day formatting (shared)
src/lib/filter.ts        fuzzyFilter — substring+prefix name search (shared)
src/components/ui/       UI primitives — Base UI under the hood, NOT Radix (see GOTCHAS.md)
src/components/          app components + shared: album-thumb, playlist-thumb, sort-menu,
                         now-playing(-context), track-context-menu, identity-track-menu,
                         track-list, clean-progress, hover-tip, sync-on-load, playlists-sync,
                         hover-scroll, touch-scrubber, playlist-tracks-sync, metrics-collector,
                         timezone-cookie, scrollbar-hover
                         (the playlists grid is app/(app)/playlists/playlists-grid.tsx; the
                         bottom search pill is app/(app)/search-island.tsx)
docs/                    ARCHITECTURE, FEATURES, ROADMAP, CONVENTIONS, GOTCHAS, SECURITY,
                         READ_QUOTA (the read-cost ledger, the Turso quota guard + August's forensics),
                         STORE_MIGRATION (the app's data moved to Turso on 2026-10-16: the
                         contract the 19xx lanes work from, and their outcomes in section 12)
ops/zenbook-meter/       the store meter deployed on the Zenbook (proxy on 8090 in front of
                         sqld on 8092; exact per-statement rows read/written; telemetry only
                         since the move) + the core fence (503 for core statements while
                         ~/lazyboy-sqld/FENCE_CORE exists; on since 2026-10-16).
                         READ_QUOTA.md, GOTCHAS.md. Nightly backups of both stores:
                         ~/lazyboy-backup/backup.py on the Zenbook, quota-forensic/BRIDGE.md
ops/zenbook-backup/      backup.py's source: every copy keeps Rem's rows only, and a table it
                         does not name fails the copy (README.md: Rem's deploy step)
scripts/backfill-from-backstop.mjs  replay the Zenbook backstop recorder's captured plays
                         into the primary (the loss-repair path; recorder lives on the
                         Zenbook at ~/lazyboy-recorder, lazyboy-recorder.timer, every 15 min)
scripts/import-extended-history.mjs  refill outage gaps from Spotify's Extended Streaming
                         History export; both importers close with scripts/import-tail.mjs
scripts/np-latency.mjs   read-only: np-change percentiles by path and kind, Home's verdicts joined to
                         the store's plays (NOW_PLAYING_2S §4.4, branch plan/0136_nowplay_2s)
scripts/fill-listened-ms.mjs  P2's one-time fill of plays.listened_ms (PLAN §11.3 step 3; --dry-run
                         first); scripts/verify-derived.mjs checks the column and its sum
scripts/script-user.mjs  every store script's required --user <uid> (OWNER_UID in Phase 1)
scripts/phase1-meta-keys.mjs  writes owner_uid, schema_version, min_reader, store_epoch into a
                         database's meta (Phase 1's deploy step on Rem's `lazyboy`)
```

**Reuse before adding:** formatting → `lib/format.ts`; name search → `lib/filter.ts` (which
folds Han scripts via `lib/han-fold.ts` — any new name match should too); album
art → `album-thumb`; sort dropdown → `sort-menu`; bottom search pill → `search-island`.

## Core rules for this repo (in addition to global CLAUDE.md)

1. **All Spotify calls go through `src/lib/spotify/`** — it owns pagination, 429/Retry-After
   backoff, typing. No raw `fetch` to `api.spotify.com` elsewhere.
2. **Domain logic is pure** in `src/lib/spotify/domain.ts` — dedupe/merge/clean/compare are
   pure functions over plain track arrays. No network, no React. Unit-testable.
3. **Token refresh is centralized** in `src/lib/token-core.ts`, reached through `src/lib/auth.ts` (the jwt callback, `getValidAccessTokenFor`). Never re-implement the
   `_ensure_token()` sprinkling that plagued the prototype.
4. **Long-running work uses the task registry** (`src/lib/tasks/`), polled by the client.
   The interface is swappable for a DB/queue later (ROADMAP: persist tasks across refresh).
5. **Mutations are server actions or route handlers.** The Spotify access token stays
   server-side and is never sent to the browser: server code gets it from
   `spotifyAccessTokenFor(uid)` (`src/lib/auth.ts`), called **after** the gate in the same
   request.
   It is deliberately not a field on the session — anything on the `Session` interface is
   serialized to the browser at `GET /api/auth/session`. See `docs/SECURITY.md`.
6. **Agents stay off friends' rows.** No agent session reads another user's rows from
   the store, its backups or its logs. Debugging uses Rem's own rows. Spotify's Developer
   Policy forbids ingesting Spotify Content into an AI model, and /privacy promises it.
   Rem's ruling: `docs/multi-user/RULINGS.md` (Oct 15, 6:21 PM).

## Next.js 16 gotchas (differs from older training data — see AGENTS.md)

- `params` and `searchParams` are **Promises** — `const { id } = await params`.
- `cookies()` and `headers()` are **async** — `await cookies()`.
- Route handler 2nd arg: `{ params }: { params: Promise<{ id: string }> }`.
- Middleware is renamed **Proxy** (`src/proxy.ts`). We avoid it: route protection is done
  server-side **in each page** via `requirePageUser()`, before that page's first read. The
  `(app)` layout gates too, but a layout is NOT a gate — it renders in parallel with
  its page, so the page's payload ships inside the layout's 307 (docs/SECURITY.md).
  Host canonicalization (`localhost` →
  `127.0.0.1`, needed so the Spotify OAuth round-trip + cookies stay on one host) is done
  **client-side** by an inline script in the root layout — a server redirect can't do it
  because Next's dev server normalizes the two hosts to one origin and just loops.
- We do **not** enable Cache Components. Data is user-specific; Spotify reads are fresh per
  request, and the store's heavy reads go through `userCache` (`src/lib/user-cache.ts`, the only
  `unstable_cache` caller), keyed on the uid, the store epoch and a write marker, so a write
  changes the key (up to 10 min late for the all-time list and the history index, which ride the
  slow marker; the library index rides `meta.library_seq`, which moves only on a library write
  (the playlist list, a playlist's tracks or their order, a re-page's refresh of a track's fields,
  Liked Songs; db.ts:787-789), so an in-place edit of a track's name, artist, album or art
  reaches it up to ~72h late for a visitor who opens Home every UTC day and 24 h later for each
  day away, through the entry's 24 h `revalidate`, one stale serve after it lapses (again at each
  later read until a refresh succeeds) and the browser's UTC-day ETag; db.ts).

## Build / run

```bash
npm run dev      # local dev (http://127.0.0.1:3000)
npm run build    # production build — MUST pass before declaring done
npm run lint
npm test         # MUST pass before declaring done — first typechecks the tests
                 # (`tsc --noEmit -p tsconfig.tests.json`: tsconfig.json excludes *.test.ts, and
                 # vitest does not typecheck), then the simulated environment (tests/):
                 # real lib code against a throwaway local SQLite file + a scripted fetch
                 # standing in for Spotify. Touches NO real store, NO Spotify, NO Vercel.
                 # Every audit-class bug fix gets a regression test here (vitest), plus the
                 # known-answer suites: node:test (store-diff, meter fence, and the meter proxy's
                 # endpoints in ops/zenbook-meter/meter-proxy-70212.test.mjs and meter-proxy-70690.test.mjs
                 # (the fence's list scan, the statement index, the 502 log line)) and plain node scripts
                 # that exit 1 on failure (scripts/test-build-skew.mjs, scripts/test-ledger.mjs,
                 # scripts/test-playlist-sync.mjs),
                 # then `python3 -m unittest discover -s ops/zenbook-backup` (backup.py's tests)
                 # and `python3 -m unittest discover -s ops/zenbook-meter` (meter-report.py's and
                 # readmeter.sh's).
```

Spotify redirect URI registered in the dashboard. Local default:
`http://127.0.0.1:3000/api/auth/callback/spotify`. Env in `.env.local` (see `.env.example`).

## Status

`docs/ROADMAP.md` holds the prioritized backlog (from the prototype's `future.txt`) and
tracks implemented vs. pending.
