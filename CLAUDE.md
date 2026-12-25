# CLAUDE.md — Lazy Boy

Project context for AI coding sessions. Read this first. Keep it current.
Role/persona prompts and the Next 16 API notes live in `AGENTS.md`.

**Before debugging, read `docs/GOTCHAS.md`** — hard-won traps (Base UI's broken
primitives, Spotify's `/tracks`→`/items` migration, the `allowedDevOrigins`
hydration trap, Spotify dev-mode 403). It will save you the investigation. Access
the app only at `http://127.0.0.1:3000`.

## What this is

A Next.js web app to manage a user's Spotify library: merge, clean and subtract playlists, mark a
playlist's duplicate songs, save the live queue, resume a playlist, keep and search the user's listen
history (Home's day strip and song table), and friends (compare your library or a playlist with a
linked friend's, queue a song for each other). No AI features (Rem, Dec 13, 2026). It is a
clean rewrite of a half-finished Python prototype on spotipy, not a web app
(`~/projects/old/og spot manager/`, outside the repo). The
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
                         /join, and the pages after Log out (/signed-out), Disconnect
                         (/disconnected) and a dead Spotify grant (/reconnect, decision 20;
                         requirePageUser sends a dead grant there)
src/app/(legal)/         /privacy and /terms, public, no session or data reads: the privacy policy
                         and end-user agreement Spotify's Developer Terms §V require. Every line
                         must stay true of the code; change what the app stores, change /privacy.
                         Each body is its text.tsx, its lines lib/copy/legal.ts
src/app/(app)/           authed shell: layout gates (requirePageUser), renders the uid for the
                         browser (components/user-context.tsx) + owns the chrome (chrome.tsx,
                         den.css skin, now-playing provider); pages bring their own <main>
                         home/ (greeting, action dock, day strip, song table), playlists/,
                         playlists/[id]/, friends/ (docs/FRIENDS.md: links, compare, queue a song;
                         every read of a friend goes through lib/friends/cross.ts), usage/ (history capture, the budget, per-page
                         load speed, Spotify calls, the recently-played quota, then the
                         rows-read ledger; no nav link; the admin's alone: anyone else gets the
                         global 404 an unknown address gets, from src/proxy.ts, lane 72729; 72722's
                         [...missing]/ catch-all is gone)
                         history-actions.ts  Home's listen-history reads (store only), the action
                         dock's data (dockDataAction)
src/app/dev/wording/     /dev/wording, where Rem changes the app's text where it shows (lane 72762):
                         every view and state on sample data (views.ts lists them, frame/scenes.tsx
                         draws them), and a save rewrites one string in src/lib/copy. Dev server
                         only: its page.dev.tsx and route.dev.ts files are routes under `next dev`
                         alone (next.config.ts pageExtensions), and each answers 404 in production.
                         `npm run dev` listens on 127.0.0.1 alone, and the save answers only a request
                         whose socket is this computer's (save/peer.ts, started by next.config.ts)
src/app/api/auth/        Auth.js route handler (NextAuth catch-all)
src/app/api/tasks/       background-task progress polling endpoint
src/app/api/metrics/     the browser's timings (lib/metrics-client.ts beacon) → client_metrics under the session's uid, dropped unless the body names it as the page's user; 204 whether or not the insert lands, 413 over 16 KiB or 50 events, 401/503 from the gate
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
                         [Dec 18, 2026, P3, live since Dec 20: Home fetches the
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
src/app/api/sync/        the open app's sync (POST): the cron's step for the session's user,
                         on a load or a return to the tab, or every 2 min when no tick has run
                         in 5 (multi-user PLAN §7.6); writes the browser's zone when it changes
src/app/api/cron/sync/   the tick (lib/sync/tick.ts, wired in tick-deps.ts): two pingers, the
                         Zenbook's timer on even minutes and cron-job.org on odd ones, one tick
                         per 45 s; Vercel cron at 07:00 UTC as the last-resort backstop; at most
                         one library rescan per tick (budget/modes.ts slows it in economy and freeze).
                         Once the Zenbook tick worker runs (ops/zenbook-tick), the route is its standby:
                         while app_meta.worker_at is under 5 min old it stamps nothing and serves
                         only users 3+ min overdue (lib/sync/handoff.ts)
src/app/api/cron/daily/  the daily chores (lib/daily-chores.ts; Vercel cron, 09:00 UTC, or a tick
                         when app_meta.daily_at is 26 h old): all-time heal + Home payload
                         rebuild, api_log/client_metrics prunes, the played_at convention check,
                         the usage check, the budget record, the token-key rotation's re-encrypt
                         (lib/token-rekey.ts), then Phase 4a's (daily-4a.ts:
                         deletion retries, day 4 of revoked, invite expiry, sweeps, the
                         cron-job.org jobs). Each isolated; answers 200; notifies nobody
                         itself: the failed chores' names go to app_meta.daily_failed, which
                         the health check reads (71806-F4)
src/app/api/cron/probe/  the planted probe (CRON_SECRET only): one forged cache entry, read back,
                         exactly one isolation event (PHASE4A.md §5)
src/app/api/admin/requests/  the Zenbook approver's API (lane 71775; APPROVER_SECRET in the
                         x-approver-secret header, lib/approver-auth.ts): GET ?state= lists the
                         join requests in one state, POST [id] {action} moves one along
                         lib/request-states.ts (409 for an illegal move); `approve` provisions the
                         friend as invite.mjs --approve does (lib/approve-request.ts)
                         [lane 71796: rem_ok and reject only under APPROVAL_CHANNEL=email]
src/app/(app)/admin/requests/  Rem's join requests page (lane 71796, admin only): Approve (robot),
                         Added, Decline, Copy link; lib/admin-requests.ts. The tick's Zenbook
                         reply carries the waiting counts (join, robot) for the ntfy push
src/app/api/cron/usage-check/  Turso quota guard (logic in lib/usage-check.ts): real usage vs
                         month pace, 500 on breach. Its reconciliation feeds /usage; the daily
                         route runs it every day. docs/READ_QUOTA.md
src/app/api/cron/store-bench/  store round-trip timings from a production function (?store=
                         core|telemetry; STORE_MIGRATION R1). All cron routes: lib/cron-auth.ts
src/app/api/cron/health/ the hourly health check (cron-job.org, failure e-mail): the owner's
                         capture, isolation events (lazyboy-app's `events`, each reported once),
                         the daily stamp, Turso's pace, the budget mode, a quiet CPU meter,
                         token blobs under a key other than TOKEN_KEYS' first (lib/health.ts);
                         since lane 71807 also a friend with no successful step for 2 h, a chore
                         the last daily run failed, the telemetry store failing for 50 min, and a
                         pace mark over 50 h old
src/app/api/cron/lease/  the tick worker's lease (lib/tick-lease.ts): TICK_SECRET alone opens it
                         (no cron secret does); a 2 h Turso group token, the telemetry token and
                         the asked active users' current access tokens, never a refresh token or
                         TOKEN_KEYS; each lease logged in lazyboy-app's `events` first
src/lib/copy/            all the text the app shows, one module per area (home.ts, shell.ts, …), each
                         line under a label that stays (HM1); docs/CONVENTIONS.md "Text on screen"
src/lib/auth.ts          Auth.js config; the session names a uid (multi-user Phases 1-2)
src/lib/token-core.ts    Spotify token refresh (centralized), keyed by uid, writes conditional on
                         the row read; token-store-app.ts is its store (user_tokens, encrypted by
                         token-crypto.ts under TOKEN_KEYS, checked by token-keys.ts's sentinels,
                         which also refuses a list that drops a key a blob still uses);
                         token-move.ts copies the admin's plaintext row in once (and back on
                         LB_TOKEN_ROLLBACK=1)
src/lib/app-db.ts        every statement on the app database `lazyboy-app` (users, user_tokens,
                         sync_state, events, app_meta, requests); its schema is app-schema.ts
src/lib/sync/            the cron tick (tick.ts: the stamp, the claim, per-user steps, the 20-s
                         reply, one rescan, the daily chores when overdue), each user's step
                         (step.ts: token, /me/player probe, harvest when harvest-policy.ts says
                         so, counted by brake.ts), history.ts (a harvest's record), library.ts
                         (the rescan: no /me, Liked read from the top, liked-diff.ts).
                         capture-read.ts + capture-health.ts: Home's capture line from sync_state
src/app/(auth)/join/     the request form (Phase 4a): /join, POST /api/join, /api/join/link; the
                         signed request cookie is request-cookie.ts, the claim app-db claimInvite
                         [lane 72094, Dec 21, 2026: /join only redirects to "/";
                         POST /api/join and /api/join/link are unchanged]
src/app/page.tsx         "/" (lane 72094): on to /home, except for a browser waiting to be let in (a
                         valid request cookie, or ?from=spotify after Spotify's 403, or a form
                         refusal's ?error=): after requireUser, its sign-up screen
                         (signup-screens.tsx; signup-client.tsx polls while waiting and starts
                         the approved sign-in), every line in lib/copy/signup.ts, the choice in
                         lib/pending-request.ts, which also sends such a browser's app pages to
                         "/" (requirePageUser) instead of /login; SIGNUPS=owner keeps all of it off
                         [lane 72710, C7, live since Dec 23, 2026: next.config.ts
                         rewrites "/" to /home in place for every browser without the lb-request
                         cookie, ?from or ?error, so only a waiting browser reaches this page; the
                         address bar keeps "/", which lib/app-path.ts reads as /home]
src/lib/deletion.ts      the deletion job (PLAN §12.3), statements as data so scripts/user.mjs runs
                         the same SQL; deletion-runtime.ts binds it in the runtime; account.ts is
                         Log out and Disconnect; daily-4a.ts the chores 4a adds
scripts/invite.mjs       --list / --approve / --revoke / --decline (Rem runs it: e-mails); Node
                         built-ins only, so any branch runs it without node_modules; --env <the
                         `vercel env pull` file, outside the repo> or the Keychain token; --dry-run;
                         refuses an app database at another schema (lane 71770)
scripts/user.mjs         --disable / --enable / --remove; via turso-mac.mjs (Keychain token)
src/lib/identity.ts      the uid, the branded Uid, the identity check, phase1Owner() (the owner
                         for the session-less paths); identity-read.ts reads it (and sign-in's
                         account_id link) from the app database, naming the user's database
                         for forUser, and adminStore() reads the admin's row for the paths
                         with no session (the cron routes); session-gate.ts and
                         require-user.ts turn it into each entry point's answer. EVERY entry
                         point a session opens gates with require*User() before its first read;
                         the session-less ones check a secret first instead: the cron routes
                         through lib/cron-auth.ts (the tick's inside runTick; the lease's is
                         TICK_SECRET), then read the admin's rows through adminStore(); the
                         approver API through lib/approver-auth.ts. /api/join and /api/join/link
                         run before there is an account, on the signed request cookie or link
src/lib/user-cache.ts    the only caller of unstable_cache (uid + owner stamp); isolation.ts
                         records an event when a check catches a cross-user value
src/lib/session.ts       getSpotify(uid): server-only Spotify client for the gated user
src/lib/user-storage.ts  per-user browser storage names, sign-out clearing, the signed-out 401
src/lib/spotify/         client.ts (fetch+pagination+429/403), resources.ts, domain.ts, types.ts,
                         messages.ts (the user-facing text for Spotify's refusals, FORBIDDEN_PLAYLIST)
src/lib/server-error-log.ts  logFailure: one scrubbed server-error row for a failure the user sees only as a sentence
src/lib/spotify/service.ts  composes resources.ts + domain.ts into the UI's operations (merge, find duplicates, save queue)
src/lib/spotify/index.ts    the layer's public entry: spotifyClient(uid, token, patient, source) → Service
src/lib/spotify/userinfo.ts  sign-in's raw /v1/me read; a 403 (the dev-mode refusal) becomes the spotify-not-registered profile and any other non-OK answer spotify-unavailable (production's split, kept by the converge, lane 71710)
src/lib/tasks/           in-memory task registry (clean-playlist progress); swappable iface
src/lib/db.ts            libSQL store (listen history + library); async; file: fallback in dev.
                         A DATABASE PER USER: forUser(uid) is the only way to a user's data,
                         at the db_name the identity read or the claim last read from the
                         user's `users` row (forUserAt records it; a changed name is rebuilt;
                         Rem's `lazyboy` is on Turso since 2026-10-16); its first open checks
                         the database's owner_uid and schema version. The plaintext token row
                         is token-move.ts's alone (the rollback copy). getTelemetryClient()
                         holds api_log, client_metrics, usage_ledger, cpu_meter and budget_days
                         (sqld on the Zenbook over the Funnel), never awaited on a user path.
                         Unset TELEMETRY_DATABASE_URL = the log tables in Rem's database.
                         docs/multi-user/PHASE1.md, STORE_MIGRATION.md, GOTCHAS.md
                         P2: plays.listened_ms, user schema step 2, NULL =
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
                         writes app_meta.budget_mode; modes.ts is what each mode slows; meter.ts
                         sums each invocation until a flush; mode.ts is the hot paths' read of the
                         stored mode (10-min memo; normal when nothing is stored, or when the
                         store cannot be read and this process has no memo; a failed read with
                         a memo answers the memo's mode, freeze included, for 10 more
                         minutes, renewed by each failed read, so a process keeps it
                         through an outage of any length); db-usage.ts is the daily Turso
                         reading per database (budget_db_days, counts only); sync-interval.ts is
                         the open tab's sync cadence from /api/sync's reply. ARCHITECTURE.md
src/lib/build-skew.ts    when a tab running an old bundle reloads itself (debounce/throttle/
                         defer). The unpinned /api/build probe overrules the cheaper
                         now-playing beacon, which a pinned tab can fake. GOTCHAS.md
src/lib/np-change.ts     the np-change beacon (change → render bound per song change, docs/NOW_PLAYING_2S.md on branch plan/0136_nowplay_2s, not on main,
                         §4.1) and playThenShow for in-app plays; handoff.ts is Home's verdict on a
                         finished song (how long it was current, the store's rule)
src/lib/np-early.ts      the document's first /api/now-playing request, sent by an inline script in the
                         (app) layout's HTML; the provider's first poll takes its answer once, under 5 s
                         old, its progress aged by the wait (lane 72717); stamped with its send time, it is
                         applied only after the state the tab holds, and a fresh poll drops it (lane 72727)
src/lib/dock-motion.ts   Home's dock motion: the pressed control as transform-origin, the exit's end
                         (den.css "The dock's motion"; tests/dock-motion.test.ts)
src/lib/touch-hold.ts    the 500 ms touch hold that opens a song row's menu (iOS sends no contextmenu),
                         and the guard that keeps a double tap's second tap from pressing its items
src/lib/tab-nav.ts       the top tabs' ←/→ and click navigation as pure steps (chrome.tsx): a press
                         moves from the last choice, and a late commit of a place left is undone
src/lib/format.ts        duration/time/day formatting (shared)
src/lib/spotify-brand.ts Spotify's logo files (public/spotify-logo-white.svg, -icon-white.svg; Rem saved
                         them from Spotify's downloads, byte for byte) and the open.spotify.com links back (71779 C1, C2).
                         components/spotify-mark.tsx is the logo, in the app header on every page (Rem, Dec 24, 2026):
                         midway between the last tab and the playing song, the icon alone under 768 px, beside the
                         song on the phone; and over Home's songs while phone search hides that header. No page
                         carries its own (lane 72781). Playlists' phone search covers the header, so
                         search-island.tsx shows the logo under it while it does (lane 72785)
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
                         /srv/lazyboy-sqld/FENCE_CORE exists; on since 2026-10-16). Runs as
                         its own account, lbsvc, sandboxed: ops/zenbook-meter/README.md.
                         READ_QUOTA.md, GOTCHAS.md. Nightly backups of both stores:
                         ~/lazyboy-backup/backup.py on the Zenbook, quota-forensic/BRIDGE.md
ops/zenbook-backup/      the nightly backup deployed on the Zenbook (~/lazyboy-backup/backup.py):
                         Rem's rows only (RULINGS Oct 15 6:21 PM): every lb-u-* copy deleted
                         first, friends never dumped, the app and telemetry copies filtered to
                         his uid, then a check that no file names a friend's database; a table
                         it does not name fails the copy. test_backup*.py (in npm test);
                         README.md is the install
ops/zenbook-approver/    the join-request approver for the Zenbook (lanes 71775/71777/71778):
                         spotify-allowlist.mjs drives the dashboard's User Management list in
                         headless chromium on a saved login (selectors TODO until checked
                         against the real tab); its own package.json, tests run there with
                         `npm ci && node --test`, outside the root npm test
                         [lane 71796: on-ping.sh, notify.sh (ntfy push), login-on-mac.mjs; no
                         timer, ops/zenbook-cron/ping.sh starts it; README.md]
ops/zenbook-tick/        the tick worker (design c, lane 71797): runs lib/sync/tick.ts itself on the
                         Zenbook, bundled by build.mjs, on credentials leased from /api/cron/lease
                         and held in memory; its only secret is TICK_SECRET. README.md: install,
                         enable, stop
scripts/backfill-from-backstop.mjs  replay the Zenbook backstop recorder's captured plays
                         into the primary (the loss-repair path; recorder lives on the
                         Zenbook at ~/lazyboy-recorder, lazyboy-recorder.timer, hourly from
                         Phase 3's deploy; every 15 min before it)
scripts/import-extended-history.mjs  refill outage gaps from Spotify's Extended Streaming
                         History export; both importers close with scripts/import-tail.mjs
scripts/np-latency.mjs   read-only: np-change percentiles by path and kind, Home's verdicts joined to
                         the store's plays (NOW_PLAYING_2S §4.4, branch plan/0136_nowplay_2s)
scripts/fill-listened-ms.mjs  P2's one-time fill of plays.listened_ms (PLAN §11.3 step 3; --dry-run
                         first); scripts/verify-derived.mjs checks the column and its sum
scripts/patch-next-router-queue.mjs  postinstall: Next 16.3.0's router-queue fix applied to the
                         installed 16.2.x (a superseded navigation became router state). GOTCHAS.md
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
   server-side and is never sent to the browser: server code gets it from `src/lib/auth.ts`,
   called **after** the gate in the same request: `readSpotifyAccessToken(uid)` where a failed
   store read must not pass for a missing token (getSpotify in `src/lib/session.ts`, the server
   actions; 8024-5), or `spotifyAccessTokenFor(uid)`, the same read with a failure answered as
   undefined (the now-playing and playlist-tracks routes).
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
  The one proxy (lane 72729) is not a gate: matched on /usage and /admin/* only, it rewrites
  anyone whose cookie does not name OWNER_UID to the global 404 (cookie decode, no store read).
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
npm run build    # production build: once before every push to main and at every merge of two lines
npm run lint
npm test         # once before every push to main and at every merge of two lines (while working:
                 # `npx tsc --noEmit` and the tests the change touches) — first typechecks the tests
                 # (`tsc --noEmit -p tsconfig.tests.json`: tsconfig.json excludes *.test.ts, and
                 # vitest does not typecheck), then the simulated environment (tests/):
                 # real lib code against a throwaway local SQLite file + a scripted fetch
                 # standing in for Spotify. Touches NO real store, NO Spotify, NO Vercel.
                 # Every audit-class bug fix gets a regression test here (vitest), plus the
                 # known-answer suites: node:test (store-diff, meter fence, and the meter proxy's
                 # endpoints in ops/zenbook-meter/meter-proxy-70212.test.mjs and meter-proxy-70690.test.mjs
                 # (the fence's list scan, the statement index, the 502 log line), and meter-proxy-72738.test.mjs
                 # (hrana over protobuf: /v3-protobuf pipelines and cursors fenced and metered) and meter-proxy-72747.test.mjs
                 # (malformed and oversized bodies, stored SQL across requests, /v1/execute)) and plain node scripts
                 # that exit 1 on failure (scripts/test-build-skew.mjs, scripts/test-ledger.mjs,
                 # scripts/test-playlist-sync.mjs),
                 # then `python3 -m unittest discover -s ops/zenbook-backup` (backup.py's tests)
                 # and `python3 -m unittest discover -s ops/zenbook-meter` (meter-report.py's and
                 # readmeter.sh's).
```

Before review rounds or the whole suite, give Rem an address that shows the change: `npm run dev` on a
fixed port against the local file store with sample rows (`TURSO_DATABASE_URL` unset; never `.env.local`, which
points at the live production store, docs/GOTCHAS.md), kept running for the session. Say the address and the
route. Screenshots are for your own checks.

After a push: read `/api/build` for the new commit, then the production row or log the change should move. After a
change to a host name, env value, scheduled job or service unit: call the old and the new address, watch two full
cycles of every scheduled caller (cron-job.org's jobs, the Zenbook pinger and worker), and list each dashboard that
held the old value before the old one is retired. Report "live" and "probe pending" separately.

Spotify redirect URI registered in the dashboard. Local default:
`http://127.0.0.1:3000/api/auth/callback/spotify`. Env in `.env.local` (see `.env.example`).

## Status

`docs/ROADMAP.md` holds the prioritized backlog (from the prototype's `future.txt`) and
tracks implemented vs. pending.
