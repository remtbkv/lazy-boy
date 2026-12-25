# GOTCHAS.md — hard-won lessons for this repo

Read this before debugging. Each item below cost real time to discover; trust it
instead of re-investigating. (Pairs with `CLAUDE.md`, `AGENTS.md`, and the other
`docs/`.)

## Runtime / dev environment

- **Access the app at `http://127.0.0.1:3000`, never `localhost`.** The Spotify
  redirect URI is the loopback IP, and the session cookie is bound to it. Cookies
  do **not** cross `localhost` ↔ `127.0.0.1`, so opening `localhost` looks logged
  out and breaks the OAuth PKCE cookie.
- **`next.config.ts` must keep `allowedDevOrigins: ["127.0.0.1", "localhost"]`.**
  Without it, Next 16 blocks `/_next` dev resources as cross-origin, the client
  runtime never hydrates, and **every interactive element silently does nothing**
  (dead buttons, dead inputs). If you ever see "buttons do nothing," check this
  and hydration FIRST — it's almost never the component.
- **Project location: `~/projects/lazyboy`.** It used to live in a
  OneDrive cloud-synced folder, where file watching was unreliable and the dev
  server served stale compiled code; it was moved to `~/projects` on 2026-06-01 to
  fix that, so HMR is now reliable. If a change still "isn't taking effect" (e.g.
  HMR websocket noise in a sandbox), the hard reset is:
  `kill $(lsof -ti tcp:3000 -sTCP:LISTEN); rm -rf .next/dev; PORT=3000 npm run dev`.
  **Kill by port, never `pkill -f "next dev"`.** That pattern matches every Next dev server
  on the machine, and this Mac routinely runs DiveLoop's three (:4000 web, :4001 dashboard,
  :4002 monitor) alongside this one — it took them all down on 2026-08-08.
- **Never run `npm run build` while `next dev` is running** — both write `.next`,
  so the dev server starts returning 500s / `ERR_INCOMPLETE_CHUNKED_ENCODING` and
  client navigation (`router.push`) silently fails. Symptom: arrow-key/link nav
  "doesn't work" even though the code is fine. Fix: stop dev, build (or not), then
  restart dev clean. To just typecheck without disturbing dev, prefer `npx tsc --noEmit`
  (the app; it skips *.test.ts) and `npx tsc --noEmit -p tsconfig.tests.json` (the tests).
- **Session is a 30-day persistent JWT** (`src/lib/auth.ts`); the cookie just marks
  who's logged in. **Spotify tokens live in the DB** (`user_tokens` in the app database,
  encrypted, since multi-user Phase 2), which
  is the source of truth, NOT the cookie. This exists because Spotify's PKCE refresh
  token **rotates on every use**: with tokens in the cookie, a page refresh fires
  several concurrent requests that each refresh with the same (soon-invalidated)
  token, and the losers get `invalid_grant` → forced re-login. Now an in-process
  lock (`refreshShared`, in `src/lib/token-core.ts`, one per user since multi-user Phase 1)
  coordinates one refresh, writes the new tokens to the DB (only while the row still holds
  the refresh token it refreshed from, so a logout's delete during the refresh stays deleted,
  70117-2; sign-in's write is a plain upsert),
  and everyone reads the latest from there. Within one request that read is deduped
  through a `cache()` promise box (`readTokensShared` in `auth.ts`) — layout + page
  `auth()` calls and both callbacks share a single primary read (measured 4 → 1 per
  `/home` render), and every refresh/write republishes the box so the same request
  never serves a pre-refresh token. The refresh-coordination paths (`coordinatedRefresh`,
  `waitForFreshToken`, cron's `getValidAccessToken`) stay on direct reads — they need
  real-time DB state. Refresh retries a 429 or 5xx at 300 and 600 ms and a network
  error or its 3 s timeout once, at 300 ms, except that a Retry-After longer than that backoff
  ends the refresh at once and holds that user's refreshes on this instance until it passes
  (capped at 30 min; lane 8054, 8024-1), and only forces re-login on a genuinely dead refresh token
  (`invalid_grant`). Older cookie-stored tokens, and the tokens a sign-in keeps in the cookie
  when its DB write fails, are migrated into the DB on the first request whose read succeeds, when
  there is no row or the cookie's grant is newer than the row (a larger `expiresAt`; 70119-2).
  Over a row the write is the refresh's compare-and-set on the refresh token of the row it compared
  against, and the request then goes on with what the store holds, so a grant another request
  migrated and refreshed in between, or a logout's delete, is not overwritten (70165-1). When
  that write fails, the request goes on with the cookie's grant, published to the token box so
  `getSpotify` reads the grant the gate allowed, and a later request retries the migration
  (70646-1). The
  cookie is never rewritten after sign-in (no-argument `auth()` drops its Set-Cookie), so the
  newer-than check is what stops a stale cookie overwriting a rotated row. If you ever wipe `data/listens.db` you'll need to reconnect once.

## Hydration mismatches (React #418/#423/#425)

Every `"use client"` component is **also rendered on the server**, so its FIRST render runs
twice — once in Vercel's Node (UTC, no `window`) and once in the browser — and any difference
in the markup is a hydration error. React recovers by throwing away the server HTML and
re-rendering the whole root on the client, which is why one stray timestamp can read as "the
page flickered". Four sources, all of them live in this repo:

- **Clock reads.** `timeAgo()` (`lib/format.ts`) compares against `Date.now()`, so a minute
  crossing between SSR and hydration flips the text. `dayLabel()` did too (a midnight crossing;
  the real #418 the client metrics caught on `/home`, 2026-08-11) until lane 72783: it now takes
  the person's today, which `home/day-cards.tsx` reads from the server's `renderedAt` during
  hydration and from the browser's clock after it.
- **Timezone.** `exactTime` (without its `timeZone`)/`exactTimeShort` format in the *rendering*
  runtime's zone. The server is UTC and the browser is not, so these differ on **every** load
  outside UTC — not just at a boundary. `clockTime`/`shortDate` take the person's zone, the same
  on both sides (Home's `tz`: `cookieDayZone()` in `lib/tz.ts`, from the `tzname` and `tzoffset`
  cookies `components/timezone-cookie.tsx` publishes, else the payload's `dayZone`). Suppressing the warning there instead kept
  the server's UTC text: from 7 PM Eastern Home called today "Yesterday" (lane 72783). Where the
  value is rendered by a server component, see `openTime()` in `app/(app)/usage/page.tsx`: shift
  by the `tzoffset` cookie and format with `timeZone: "UTC"` and a pinned locale, so nothing
  depends on the runtime's zone.
- **Locale.** A bare `n.toLocaleString()` groups by the runtime's default locale (`13,464` on
  Vercel vs `13.464` in a de-DE browser). Pin the locale — `toLocaleString("en-US")`, or a
  module-level `new Intl.NumberFormat("en-US")` as `usage/ledger-days.tsx` does.
- **Browser-only state.** `localStorage`/`sessionStorage`/`matchMedia`/`window` must not be
  read in a `useState` initializer or in a render branch. Read them in a `useEffect` (the
  now-playing localStorage instant paint, `now-playing-context.tsx`) or through
  `useSyncExternalStore` with a server snapshot (the `(hover: hover)` query in
  `now-playing.tsx`).

**House fix policy, in order:**
1. Make the first render deterministic — compute from props or a fixed anchor, move the
   browser-only read into an effect.
2. If the text is genuinely time-relative and a mounted gate would just trade the mismatch for
   a flash of blank, put `suppressHydrationWarning` on the **smallest element that contains
   the text**, with a one-line comment naming the mechanism (see `PlayedAt` in
   `home/den-home.tsx`). Note what it actually does: React
   keeps the SERVER string in the DOM until something re-renders that subtree, so it silences
   the error but does not correct the value.
3. Never blanket-suppress a container. It would hide every future mismatch inside it.

## Base UI primitives — NOT Radix

The `src/components/ui/*` components are generated against **`@base-ui/react`**
(v1.x), not Radix. Base UI differs in ways that broke things here:

- **Controlled `Checkbox` / `Input` `onChange` does not propagate** in this
  React 19 setup — the controlled value snaps back / never updates. `ui/input.tsx`
  was rewritten to a **native** `<input>`, and `ui/checkbox.tsx` to a visual-only
  `<span aria-hidden>` driven by `checked`. Nothing imported either rewrite, so lane
  71616 (finding 70528-2) deleted both files.
  Do **not** reintroduce Base UI controlled form inputs.
- **A native `<input>` nested in a `<label>` double-fires `onChange`** here (one
  click → two toggles → net zero). For clickable rows, put a single `onClick` on
  the row and keep the checkbox **visual-only** (`ui/checkbox.tsx`). The rows that
  did this left with the Clean, Merge and Subtract panels in b96a2ffb, and
  `ui/checkbox.tsx` itself was deleted in lane 71616 (finding 70528-2).
- **`DropdownMenuLabel` must sit inside a `Menu.Group`** or Base UI throws
  `MenuGroupContext is missing` (crashed the profile menu → "page couldn't
  load"). It's a plain `<div>` now.
- **Base UI `Menu` has no `openOnHover` prop.** Hover-to-open is done with
  controlled `open` state + a close-delay bridge in `chrome.tsx`.
- Triggers use the **`render`** prop, not Radix's `asChild`.

## Spotify Web API — changed since model training data

- **Playlist tracks moved from `/playlists/{id}/tracks` to
  `/playlists/{id}/items`.** The old `/tracks` endpoint now returns **403** for
  GET (and writes). Use `/items` everywhere (GET list, POST add, PUT replace).
- **Saving a song and unfollowing a playlist go to `/me/library`** (`PUT` and `DELETE`; lane 72777): the Feb 2026
  changelog lists `PUT /me/tracks` and `DELETE /playlists/{id}/followers` as removed. `uris` (Spotify URIs, at most
  40) goes in the query, not a JSON body. Spotify splits the decoded query on commas, so `resources.ts` refuses an
  id that is not plain base62 before it sends anything. A refused save or unfollow is logged like any other refusal
  (`lib/server-error-log.ts`), and when Merge, Save diff or Clean could not unfollow its unfinished playlist the
  toast adds `PLAYLIST_LEFT` (`lib/spotify/messages.ts`; lane 72780).
- **Response key renames** (see `resources.ts`):
  - Playlist object: the track-paging object is under **`items`**, not `tracks`.
    Read the count as `raw.tracks?.total ?? raw.items?.total`.
  - Playlist item rows: the track is under **`item`**, not `track`. Read
    `i.item ?? i.track`.
- The HTTP client (`client.ts`) retries a **403** once, 500 ms later (`FORBIDDEN_RETRIES`):
  Spotify sends 403 both for a transient burst and for a real refusal (another account's
  playlist in development mode, next bullet), so a second 403 is returned at once. A 429 is
  retried 3 times (patient: 12) on its Retry-After; one asking for more than 120 s
  (`HARD_BAN_S`) is returned at once.
- **Development-mode restriction:** the Spotify app is in dev mode, so reading
  **any other user's** profile/playlists returns **403** (confirmed even for the
  official `spotify` account). This blocks **Compare-a-friend, the playlist
  subtracter, and all friend features** until the user adds those people to the
  app's allowlist in the Spotify dashboard → User Management. **Not fixable in
  code.** Don't keep retrying or assume the user ID is wrong — it's a dashboard
  setting the user controls.
  Dec 8, 2026: Spotify renamed development mode the Personal tier (the owner plus up to five other
  users in User Management), and its December 2026 changelog "Corrected the previously documented
  owner/collaborator-only read restriction" on `GET /playlists/{id}/items`: "Accessible user-owned
  playlists can be read without ownership or collaboration", "subject to playlist visibility and
  authorization". The 403s above were seen before that change. Whether a friend's public playlist now
  reads for this app is unprobed, so keep the handling below until a live read says otherwise.
  `GET /users/{id}/playlists` is still absent from the reference (sources: lane 70296's REPORT).
  What the app shows for it: Merge and Subtract picking a followed playlist, Resume starting one
  the library sync never cached, and the playlist page opening one, show `FORBIDDEN_PLAYLIST` (`lib/spotify/messages.ts`). Only a 403 maps to
  it; any other status keeps its own message, so a deleted playlist or a rate limit is never
  reported as another account's (findings 8362-2, 8388-1, 8472-1, 8472-2, 70159-1's 403 half).
  Since Rem's call 3 (Dec 23, 2026, lane 72721) no toast or page shows Spotify's text: a 404 on
  those reads (Merge, Subtract, Clean's target, Resume) is `PLAYLIST_GONE`, the playlist page
  shows not-found for a 404, a 429 is `TRY_AGAIN_SHORTLY` (the app's own pacing, never blamed on
  Spotify; the page shows its retry note), anything else `SOMETHING_WENT_WRONG`; actions.ts's
  fail() logs the status and body as a scrubbed server-error row in client_metrics. Until then
  Merge and Subtract passed Spotify's body on, the playlist page had its own rate-limit note, and
  Resume answered a 404 on that read with its "No active device" sentence (70159-1's 404 half).
  [Review of lane 72721, Dec 24, 2026: a 404 is `PLAYLIST_GONE` only for a playlist the app knew
  was readable, a stored row the user owns or tracks it read before (`lib/missing-playlist.ts`); a
  stored row of another owner is `FORBIDDEN_PLAYLIST` and a playlist the app knows nothing of
  `SOMETHING_WENT_WRONG`. The review reports that Spotify answers 404 to apps registered since its
  November 2024 change for its own editorial and algorithmic playlists (Discover Weekly and the
  like); this file did not record that before, and no such read is in the app's logs. fail() also
  answers every error that is not a Spotify refusal (a dropped connection, an abort, Save queue's
  stall) with `SOMETHING_WENT_WRONG` and logs its text as the same scrubbed row; only a
  `ShownError`, one of the app's own sentences, is shown.]
- **Sign-in by an account outside that allowlist:** `/v1/me` answers 403 with a plain-text
  body ("The user is not registered for this application..."). Auth.js JSON-parsed it and
  showed its generic "problem with the server configuration" page (production, 2026-10-14).
  `src/lib/spotify/userinfo.ts` now reads `/v1/me` for the provider and the signIn callback
  sends that case to `/login?error=SpotifyNotRegistered` [lane 72094, Dec 21, 2026: to
  `/?from=spotify` under `SIGNUPS=invite`, where the home page asks for the request, since the 403
  tells the app no name or e-mail; /login's line stays for `owner`]. Letting the person in takes both
  the dashboard's User Management list and an invite in the app database: an allowlisted
  account with no `users` row is refused (AccessDenied) unless it carries the request cookie
  of an invite Rem approved, under `SIGNUPS=invite` (`identity-read.ts resolveSignIn`).
- **The same song carries different track ids in different places (relinking /
  duplicate releases).** A track stored in a playlist and the *same* track as it
  comes back from `/me/player/recently-played` can have **different ids** (market
  relinking, re-uploads, alternate releases). So anything correlating plays to a
  playlist must match on **`(artist, title)`**, not the id — this is the same
  identity the dedupe/clean features use (FEATURES § Track identity). Resume does
  exactly this: it matches a play to a playlist position by id first, then falls
  back to `(name, artist)`, so relinked plays still count.
- **`DELETE /playlists/{id}/items` removes EVERY occurrence of a uri** (per-position
  removal is gone). Removing one copy of a repeated song therefore means delete all,
  then `addItemsAt` the others back. `removeFromPlaylistAction` does that only after
  checking the cached list is the live one (snapshot, else a full list compare) and
  refuses playlists holding local files or episodes, whose cached positions aren't
  Spotify's. The page badges only the later copies (`duplicatePositions`).

## Architecture added recently

- **Persistent playlist library (DB-backed):** the full library is stored in
  libSQL (`playlists` table in `src/lib/db.ts`, native order). `/home` and
  `/playlists` read it **on render — no Spotify call**, so pages are
  instant and never block/rate-limit on a library scan. Freshness is the **cron
  tick's** job: `/api/cron/sync` (no session) rescans one user a tick, each user every
  30 min while they listen and 150 min idle (`sync_state.next_rescan_at`) — that is the
  authoritative refresh. Economy and freeze slow or stop the cron's rescans (see "Freeze stops
  the cron's library rescans" below).
  `playlists-sync.tsx` (client) is only the fallback: it fires
  `POST /api/playlists/sync` when the store is empty or >2 h stale, which in
  practice means a cold start or a dead cron. That POST returns a task id
  immediately and the scan runs off the request; the client polls it and
  `router.refresh()`es **only on a cold start** (empty grid → fills as the
  playlist list lands, settles when the scan ends). A routine stale kick stays
  silent so the grid never shifts under you.
  `me_id` + `playlists_synced_at` live in the `meta` table [lane 72716: storePlaylists no longer
  writes `playlists_synced_at`, which nothing read; rows written before stay, unread]. (The
  old per-page `/api/playlists?offset=` waterfall and its `myPlaylistsPage` chain
  were deleted.) `playlists-grid.tsx` has fuzzy search; thumbnails are lazy.
  **Creating a playlist must also write the store** — the
  grid renders only from the DB, so merge / save-queue / clean / save-diff
  call `recordNewPlaylist()` (→ `db.upsertStoredPlaylist`, position −1 = sorts first) right
  after the Spotify create; without that the new playlist is invisible until the next
  full sync (up to 30 min in normal mode, 120 in economy, none in freeze). The backup
  Clean's Phase 2 creates when Phase 1 made none (`reconcileClean`, after its own scan)
  makes the same best-effort upsert in `src/lib/clean/run.ts` (finding 70170-1).
- **Playlist detail pages serve cached tracks, revalidated by `snapshot_id`.** Paginating a
  playlist's tracks from Spotify on every visit was the main slowness. Tracks are cached per
  playlist in `playlist_tracks` (+ `tracks`), read on render via `getPlaylistTracks`; the
  page renders from the store only, with no Spotify call on render. Spotify's playlist
  object carries a `snapshot_id` (changes only when the playlist's contents change). We store it
  (`plsnap:<id>` in meta) and re-fetch tracks **only when it differs** — so an unchanged
  playlist is never re-paginated, and a changed one is always caught. `PlaylistTracksSync`
  is rendered on every visit with a cached track list; it POSTs the cached snapshot to
  `/api/playlists/[id]/tracks`, which makes ONE cheap call to read the current snapshot_id
  and only re-paginates when it differs from the cached one the client sent. An unchanged
  playlist costs a single request: one Spotify header read per visit, at most once per
  playlist per minute per tab (the component's cooldown). A changed one re-fetches + stores,
  answers with the snapshot it stored (the component stamps that key so the refreshed page
  does not read the header again), then `router.refresh()`. Cold
  cache streams a live fetch that fills it, reading the header before the tracks as the route,
  `removeFromPlaylistAction` and the library sync do. A writer that stores a snapshot must
  read it before the tracks, because a header read after the tracks
  can store old tracks under a newer snapshot, which no check re-fetches (lane 70133, finding
  70116-4). `removeFromPlaylistAction` updates the cache so
  removes don't reappear. Do NOT bulk-refresh every playlist on a schedule (rate-limit
  trap) — revalidate per-playlist on visit via snapshot.
- **Listen-history backend (`src/lib/db.ts`):** **libSQL** (`@libsql/client`) against
  Turso `lazyboy` since 2026-10-16 (from 2026-08-08 to then a **self-hosted `sqld`** on the
  Zenbook over the Tailscale Funnel served it; that sqld now holds only the telemetry tables),
  so it persists on Vercel's serverless runtime. `TURSO_DATABASE_URL` + `TURSO_AUTH_TOKEN`
  select it (they carried Turso Cloud until 2026-08-08, the sqld until 2026-10-16, and Turso
  again since); with both unset (dev) it falls back to
  a local file at `data/listens.db` (gitignored). **All `db.ts` functions are async**
  (network DB) — `await` them. Synced from `/me/player/recently-played` in
  `sync/history.ts`. Tables: `tracks`, `plays` (deduped on `played_at`), `contexts`
  (resolved playlist/album names for the "From" column). The listen history lives on the
  home page (`/home`, streamed below the quick actions) — per-day cards + a searchable log.
- **Dev and benchmarks run against the LIVE production store — point heavy local work at the
  local file DB.** `.env.local` carries `TURSO_DATABASE_URL`, so `next dev`, every open
  localhost tab, `npm run build` prerenders, and every `bench-reads.mjs` run hit the real
  store. On Turso that was billed: two dev-heavy days (2026-08-01 and 08-04/05) each burned on
  the order of 100M rows and drove a 75%-quota warning email. From 2026-08-08 the self-hosted
  store metered nothing, so the money reason was gone and the other two remained — a local dev
  server WRITES to production data, and its load landed on a laptop in Rem's apartment that
  production depended on. Since 2026-10-16 the data is on Turso `lazyboy` again, so a local dev
  run spends the metered quota again, still WRITES to production data, and loads the store
  production depends on.
  Rule: benchmark/verification/agent runs default to the local file (`data/listens.db` — run
  with `TURSO_DATABASE_URL` unset) unless the point is to measure the real store. Don't leave
  localhost tabs open on a dev server pointed at it — the 2-min sync poll re-renders all day.
- **`recently-played` only returns the last 50 plays — this drives the whole sync
  design.** Spotify caps that endpoint at 50 and won't page back further, so any play
  that scrolls off before you poll is **gone forever**. Completeness therefore depends
  on polling often enough that <50 plays pile up between runs (50 ≈ 3h of nonstop
  listening). A heavy user can do hundreds of plays/day, so a once-a-day poll loses
  most of them — don't "optimize" the sync down to infrequent.
- **History sync runs without `setInterval`** (serverless has no long-running process),
  and there is **no manual sync button** — it's fully automatic. One shared step per user
  (`sync/step.ts`, run by the tick in `sync/tick.ts`), triggered by: the **two pingers** on
  `/api/cron/sync` (the Zenbook's user timer `lazyboy-cron-sync.timer` on even minutes, and
  cron-job.org with its own secret on odd ones; next bullet), with a daily **Vercel Cron**
  (`vercel.json`) as the backstop; and the **open app** (`SyncOnLoad` → `POST /api/sync`: a
  load or a return to the tab runs the step at once, the 2-minute timer only when no tick has
  run in 5 minutes; the timer's interval is the one each reply carries, 2 min in normal mode and
  5 in economy and freeze, `lib/budget/sync-interval.ts`). Every scheduled hit carries `Authorization: Bearer $CRON_SECRET`
  or, from cron-job.org, `Bearer $CRON_SECRET_EXT` (fail-closed: an unset secret matches nobody, so the pinger holding it is refused; `src/lib/cron-auth.ts`). A GitHub Actions cron drove this at
  first but was removed — GitHub schedules best-effort and real spacing stretched to hours,
  which loses plays against the 50-play window; a dedicated pinger holds a tight cadence.
  A rotation of `CRON_SECRET` must update every copy listed in `docs/SECURITY.md`; a pinger
  left holding the old one fails with a 401 that nothing reports (both the cron-job.org job
  and the Zenbook's root `lazyboy-sync.timer` sat failing that way for months).
- **Two pingers share one tick per 45 s, so with both alive the app ticks every minute and
  each user is still probed every 2 minutes.** `/api/cron/sync` stamps `app_meta.tick_at`
  before any work (a compare-and-set, `stampTick`); a call inside the window answers 200
  `skipped: "recent tick"`. So calling the route twice to test it runs one tick, and a reply
  with `skipped` is health, not a fault. A failed stamp or claim ends the tick (`skipped:
  "store"`): nothing gets past the guard without it. Users are due on a 2-minute lattice offset
  by their uid (`nextDue`), so the even minute's tick serves some and the odd minute's the
  rest; a user's next due time moves only when their step is released. The Zenbook's timer
  must fire near the top of its minute (`OnCalendar=*:0/2`, `AccuracySec=1s`): systemd's
  default accuracy places it anywhere in the minute, and past :15 every cron-job.org tick lands
  inside the 45-s window and is skipped (capture is fine, the cadence halves). `CRON_SECRET_EXT`
  (cron-job.org) opens `/api/cron/sync` and `/api/cron/health` and nothing else, and on sync
  always gets a bare `{"ok":true}` at once, before
  its tick runs in `after()`, even when capture is broken: the owner alarm (503 `no-token`,
  `admin-status`, `decrypt`) answers `CRON_SECRET` alone, read from the app database before the
  stamp so it does not depend on which pinger ticked. The Zenbook's body names the admin's step
  with its trigger and count and a friend's by its code alone, so `ping.log` never records when
  a friend listens (RULES 11). To see what ticks did, read the Zenbook's `ping.log`, never
  cron-job.org's execution history. Never fold `CRON_SECRET_EXT` into `cronAuthorized()`: that
  would open the daily chores, the store bench and the usage check to a third party (PLAN §5.5).
- **The tick's probe is `/me/player` alone, and most ticks harvest nothing.** It reports the
  active device's track (and 204 only when no device is active), which is all the harvest
  policy needs (`harvest-policy.ts`). What it saw lives in the user's `meta.probe`, written only
  when the track or the play state changes. A harvest (one recently-played call, the scarce
  bucket) runs on a track change, the session's tail and one retry ~5 minutes after it, 25
  changes, the hourly backstop, or the open app's catch-up; each is tagged `harvest:<trigger>`
  in `api_log.source`, which is how Phase 3's soak counts them (~150 a day for Rem against 280
  before). A probe that changes nothing writes nothing and harvests nothing: a quiet tick is
  one Spotify call per user and a few app-database statements (the stamp, the claim, each
  user's token read and release), none in the users' own databases.
- **Day buckets use the user's timezone, sent from the browser — never `'localtime'`.**
  Turso runs in UTC, so `date(played_at, 'localtime')` would bucket by UTC and plays after
  UTC-midnight show up on "tomorrow." Spotify's API has no user timezone, so `TimezoneCookie`
  writes the browser's UTC offset to a `tzoffset` cookie; `tzOffsetMinutes()` reads it. It also
  writes the IANA zone (`tzname`), which `/api/sync` stores as the user's `user_tz` when it
  changes: the Home payload is built on the write path, with no cookie, and buckets in that zone
  (New York until a browser has published one), its DST check against it (design C §3.3).
  `getDailyStats` shifts each play by that offset in JS to bucket by local day; `getPlaysByDay`
  applies it in SQL via `date(played_at, '±N minutes')` (`localDay()` in `db.ts`). Caveat: one
  current offset is applied to all rows, so plays within ~1h of a
  *past* DST change can land a day off — fine for personal history. Cron-context callers
  (no request) get offset 0, but they don't compute day buckets, so it doesn't matter.
- **Listened time ≠ play count — it's measured per play, capped at the song.** Spotify's
  `played_at` is when a play ENDED (verified on 13,262 production plays, 2026-10-03: the gap
  from the previous play matches a play's own duration to ~0.5 s; it was wrongly documented
  as the start until then). So each play counts the gap since your *previous* play, capped at
  the track length, and a song you skip part-way counts only the seconds it actually ran
  (`src/lib/skip-rule.ts`, used by `recomputeSkipFlags` / `getDailyStats` / `alltime_stats`).
  The same run time drives the skip verdict (< 40% of the song; 35% before Oct 21, 2026). A play that ran under 5 s
  counts **zero** (`LISTEN_MIN_MS`). A play after an idle stretch (previous play more than a
  song-length earlier) is assumed to have run in full — the best estimate available, since
  Spotify reports *when* a play ended, never *how long* it ran. Spotify has flipped this
  convention before, so `/api/cron/daily` runs `checkPlayedAtConvention()` and logs an
  error if gaps start matching the EARLIER play. Plays are always the real count; this only
  shapes the "listened" totals. Whole-table totals (`alltime_stats`) are cached in `meta` and
  recomputed on write; per-day totals compute live. Verdicts stored before the fix were
  re-ruled by `scripts/migrate-skip-rule.mjs`.
  A play ruled while its song had no duration (a song first seen in the extended-history
  import) counts as not skipped and in full; when the duration lands, the writer re-opens that
  song's verdicts in the same batch (`reopenVerdictStmts` over `durationArrivals`), re-rules
  them and refreshes `alltime_stats` and Home's payload once (`refreshAfterDurationArrivals`;
  the library sync once at its end). **A new way for a track's duration to land must do the
  same** (findings 8095-1, 8133-1, 8150-2). [Dec 18, 2026, P2 and P3 on local `main` only: the
  listened time is now stored per play (`plays.listened_ms`), so the same re-open also sets
  `listened_ms` NULL, sets `meta.alltime_dirty` and bumps the segments of that track's plays. Lane
  71492 widened the trigger from a duration arriving to any duration change, since a known duration
  that changes can flip a verdict too.]
- **The daily chores have their own route, `/api/cron/daily` — never route by a header.**
  They sat in `/api/cron/sync` behind `if (req.headers.get("x-vercel-cron"))`, a header Vercel
  does not send (it sends `x-vercel-cron-schedule`), so the all-time heal, the prunes and the
  convention check did not run from Aug 10 to Oct 15, 2026: `api_log` kept ~80K rows past its
  30-day TTL, and nothing failed. The fix needs no sniffing at all: a separate path in
  `vercel.json` (`0 9 * * *`) behind the same `CRON_SECRET` check, which proves a test
  (`tests/cron-routes.test.ts`) can call it. 09:00 UTC, not sync's 07:00: the Zenbook reboots
  around 07:00 UTC and the prunes and ledger rows go to the telemetry store on it. Each chore
  is isolated, and the route answers 200 with each outcome: it notifies nobody. It does not
  re-enable the cron-job.org job (the old block's `ensureCronJobEnabled`): that job holds a
  stale secret, so re-enabling it only bought a daily "disabled automatically" e-mail.
- **Two clients — a user's database and telemetry — and no replica. The user's database
  (`forUser(uid)`, multi-user Phase 1) is every read, every write and all of that user's
  `meta`; `getTelemetryClient()` is `api_log`, `client_metrics`, `usage_ledger`, `cpu_meter`,
  `budget_days` and `budget_db_days` and nothing else** (the split: `docs/STORE_MIGRATION.md` §4-§6, which names the first three; `cpu_meter` and `budget_days` joined with the budget meter, `src/lib/budget/`, and `budget_db_days` with its daily reading per database, lane 71738 row 6). Never put a log-table statement on a user's database or
  in its batch, and never await a telemetry call on a user path (static check S7): the telemetry store is the Zenbook behind the Funnel, which stalls, and its fetch gives
  up after one 4 s attempt so a stall costs a log row. `tests/telemetry-down.test.ts` holds
  the sync and the Home payload read to their normal time with that store hanging or refusing.
  Since 2026-10-16 core is Turso `lazyboy` and telemetry the Zenbook. **A `void` telemetry call
  can be lost when the function returns first**: after the cutover, `api_log` rows from the
  2-min cron ticks fell from 12-17 per 10 min to 0 while every tick answered 200 (lane 1903).
  On one store the insert rode the connection the awaited core writes were using; on its own
  client the response goes out before the insert is sent and Vercel suspends the function. Every
  such call goes through `afterResponse()` (`lib/after-response.ts`): Next's `after()`, or the
  write at once where there is no request scope (scripts, tests), never awaited on the user path.
  `tests/telemetry-after.test.ts` holds a cron tick's rows in the after() queue and greps `src`
  for a bare `void` telemetry call.
  Row-scanning reads used to be served by a libSQL embedded replica behind a
  per-request freshness gate; that machinery was switched off in production on 2026-08-03 and
  deleted on 2026-08-11 (see "Retired: the embedded replica" below). What keeps reads cheap now
  is that the render paths barely read: Home paints from a payload materialized into `meta` on
  the write path, and the day list, the All time list once the history payload has landed
  (`home/memory-rows.ts`), and search filter a payload the browser already holds. Writes
  and everything touching `meta` were always on the primary — the token/lock rows must never be
  read from a copy another instance's refresh hasn't reached, which is the `invalid_grant` race
  `acquireLock` exists to prevent.
- **The dock actions that create a playlist hold a store lock while
  they run.** Merge (per source set), Save queue (per user), Subtract's save
  (`saveCompareDiffAction`, per name), and Clean (per playlist) take `acquireLock(name, 5 min)`, a `lock:<name>` row in the user's
  `meta`, and answer "… is already running." while it is held (finding 7898-2). The lock is
  released in `finally`; a function that dies before that holds it until the 5 minutes pass.
  The nightly backups drop `lock:%` rows ("Backups hold no Spotify token").
- **The render-path reads are cached in Next's data cache, and `meta.write_seq` — not a
  timer — is what keeps them fresh.** Every day-strip / per-day / playlist-grid read is a scan
  against a remote store: revisiting a day re-read the whole `plays` table to produce a
  byte-identical answer (and on Turso, which billed rows SCANNED, re-paid for every row).
  Measured 2026-08-05 against Turso's primary, medians (min–max), n=7, 6,995 plays: one day's plays 722 ms (170–1,023), the 14-day
  strip 896 ms (235–3,008), the whole-history strip 1,405 ms (1,047–4,474) — the last of which
  fired on *every* Home mount. (A second session half an hour later put the same day read at
  136 ms; absolute figures are session weather, the shape isn't. `bench-reads.mjs day` re-runs it.) So `getPlaysByDay` / `getDailyStats` / `getAllTimePlays` /
  `getStoredPlaylists` are wrapped in `userCache` (`src/lib/user-cache.ts`, the only
  `unstable_cache` caller, which also keys every entry on the uid and the store epoch) in two shapes:
  **LIVE** (today, yesterday, the strip, the playlist grid) takes
  `meta.write_seq` as an argument purely so it lands in the cache KEY — any write that changes
  what they read bumps the marker, so the next read has a different key and recomputes. That is
  the whole freshness guarantee for TODAY, and it is why the ~2-min sync still surfaces new
  plays immediately: `recordPlays` bumps the marker, and `dropWriteSeqCache()` drops the
  request's shared copy of it, so the re-read that follows a sync cannot be served the pre-sync
  entry.
  The `revalidate` on those entries is a garbage bound on superseded keys, **not** the
  freshness mechanism — never reach for a shorter TTL to "make it fresher", the key already
  did it. (The all-time list, `getAllTimePlays`, keys on the slow marker instead: `write_seq`
  published at most every 10 min, so a new play reaches it up to 10 min late.) **FROZEN** (a
  day at or older than **today−2 in the user's zone**) carries the marker in its key too
  (audit 2026-08-19, T1.7: the backstop replay and the `source`/`ctx_orphan`/`skipped`
  rewrites change past days); what makes it frozen is only the longer TTL on superseded
  keys, so a later visit costs the marker read, not the day's rows. The cutoff is
  today−2, not yesterday: plays only land at "now", but a resumed sync backfills up to
  Spotify's last-50-plays window, so yesterday must stay live. And frozen entries still expire
  daily rather than living forever, because two columns of a past day are *derived* and can be
  rewritten later — `source` resolves from `contexts` (a name that 403'd at play time can
  resolve a month on) and from `plays.ctx_orphan`, which flips when a playlist's membership
  changes. If the marker can't be read at all, the call runs UNCACHED — without it there is no
  proof an entry is current, and fresh-but-slow beats stale.
  Two traps when verifying this: `unstable_cache` is bypassed for any request carrying
  `cache-control: no-cache` in dev (`incremental-cache/index.js`), so a probe fetched with
  `cache: "no-store"` will show a DB read on every hit and look like the cache is dead — use a
  cache-busting query param instead; and never cache anything from `meta` (tokens, locks,
  `*_synced_at`) or the auth path — those are coordination reads and must stay live on the
  primary.
- **The Data Cache OUTLIVES THE DEPLOY, so a cache key must identify the payload SHAPE, not
  just the data.** This shipped broken on 2026-08-05 and is the one cross-deploy hazard every
  `userCache` entry in `db.ts` shares. The search index was keyed on
  (key parts + `MAX(rowid)` version); adding album art changed what the cached function
  RETURNED but moved neither, so the new deploy hit the previous deploy's entry, got the old
  bare-array value, destructured it as `{ images, tracks }` into two undefineds and served a
  body with no tracks in it. Every browser then silently lost its index and fell back to a
  server search per keystroke. Reproduced locally, `next start`, no Vercel needed: build with a
  marker in the cached value → request it → change the marker → rebuild **without** clearing
  `.next/cache` → the route still serves the FIRST build's marker. Bump a shape token in the key
  parts and the same rebuild serves the new one. So: **changing the return shape of a cached
  read means moving its cache key in the same commit** (`LIBRARY_INDEX_SHAPE` /
  `HISTORY_INDEX_SHAPE` are the pattern —
  it keys the entry AND rides in the ETag, so the server cache and the browser cache invalidate
  together). `TrackStats` / `DayStats` / `StoredPlaylist` are the shapes the other cached reads
  serve; add or remove a field on one of them and its key must move too. Nothing detects a
  stale-shaped entry at runtime, and it does not expire for a day (`FROZEN_TTL_S`: the
  "plays-by-day-frozen" entry and the two search payloads) or an hour (`LIVE_TTL_S`:
  "all-time-plays", "daily-stats", "plays-by-day-live", "stored-playlists"); after it lapses,
  Next serves
  it once more while it refreshes, and again at each later read until a refresh succeeds (db.ts,
  the library payload's staleness bound).
- **A write that changes what a history segment shows must move that segment's version in the
  same batch** (P3 on local `main` since Dec 18, 2026, not deployed; multi-user PLAN §9.1). A
  segment's body is cached by `userCache` and stored in the browser under
  `<epoch>.<version>` from `meta.seg_seq:<YYYY-MM|catalog>`, so nothing else invalidates it. Rows
  added to `plays` are counted by the count step (`SEG_COUNT_STMTS` in db.ts, a copy in
  `scripts/import-tail.mjs`), which moves `n` and `v` for any writer, an older build included. Every
  other change needs a bump: a re-opened or re-ruled verdict or `listened_ms` (the successor's month
  as well as the insert's), a `ctx_orphan` flip, a context's name, a played track's name, artist,
  art, album or duration, a script's batch (`segBumpStmts`, `segBumpWhereStmt`, `trackSegBumpStmts`,
  `orphanFlipStmts`). Put the bump in the writing statement's own batch, never a second round trip
  (lane 71485, Codex review item 7), and give it a test that writes to an old month and sees only
  that month's `v` move. P2's pairing rule is the same kind: every statement that sets `skipped`
  NULL sets `listened_ms` NULL too. The daily heal recounts `n` and records `meta.seg_drift`; it
  cannot see a body change that left `n` alone.
  The shape tokens in `src/lib/search-shape.ts` are separate per payload: `LIBRARY_INDEX_SHAPE`,
  `HISTORY_INDEX_SHAPE` (the single body, still served as the fallback) and `HISTORY_SEGMENT_SHAPE`
  (`"s2"` since lane 72745, Dec 24, 2026). Changing a segment's wire format moves the segment token. Rolling P3 forward after a
  rollback moves it too, because a build without P3 bumps nothing: a lane 71491 probe had such a
  build rename a song in a month with no new row, and that month's version stayed put. The route
  answers a tab still on the old token with 409.
- **What a cached callback throws goes to the server log, so it carries no user data.** On a
  stale entry Next answers the stale value and reruns the callback in the background; if that
  throws it logs `revalidating cache with key: <key>` and the error (next 16.2.6
  `unstable-cache.js`, the isStale branch), and Node prints the error's own properties. The
  history segment's "moved" error once carried the body it read, so a month's album, art and
  context names reached the function log (finding 71761 F2). Pass what a caller's catch needs
  outside the error: `db.ts` `movedSegments` is a WeakMap keyed by the error. The key itself
  (uid, db name, epoch, segment, version) is in that line and cannot be kept out.
- **A client must never treat "HTTP 200" as "a payload I can read", and never let a failed
  request leave a spinner up.** Same incident, second half: the search box hung on "Searching…"
  indefinitely, which was NOT the stale shape (that degrades to the server fallback) but a
  rejected server action with no `.catch` — the state that renders the spinner was only ever
  cleared on success. Any promise a view's pending flag depends on needs a failure path that
  records the attempt under the same key a success would, or the UI waits forever. Verified by
  aborting the action in Playwright: before, "Searching…" at 9s and counting; after, a real
  message at 300ms.
- **RETIRED: the embedded replica (2026-08-03 off, 2026-08-11 deleted).** Kept here as one
  block because the findings cost real measurement and would be re-derived by anyone who
  proposes a local copy again. It guards nothing in the current code — `db.ts` has no replica
  code left; git history has it.
  - **Serverless is the wrong host for it.** Every cold instance pulled the full ~17 MB copy,
    and the cron tick every ~2 min means most instances exist only to write and exit: ~12–17
    bootstraps/day of pure waste, 77% of Turso's free 3 GB/mo syncs quota burned in three days
    (the eager warm in `src/instrumentation.ts` was removed 2026-08-03, then the whole replica
    was switched off).
  - **A bundled snapshot cannot fix that — the primary rotates its libSQL replication
    generation periodically** (2026-08-01: as often as every ~7–11 min, gen 4470→4473 over ~25
    min, but a later 19-min window sat on one generation; the cadence is variable and any
    rotation inside a deploy's lifetime kills a seed). Same-generation seed ~0.9 s vs ~2–6 s for
    a full sync, but one generation behind costs ~6 s and two behind ~14 s — *worse than
    starting empty*.
  - **`sync()` succeeds against a corrupt local file**; the failure only surfaces on the first
    query, so the boot path proved the copy with two indexed counts before trusting it.
  - **Minimal resumable file set when copying a replica: `.db` + `-info` + `-wal`** — `.db`
    alone throws `InvalidLocalState`, and omitting `-wal` silently loses every row still in the
    WAL (6,667 of 6,670 plays, measured). This one still applies to `data/replica.db`, which
    survives on the Mac as a local data copy that `bench-reads.mjs` measures against.
- **Metered stores block on ANY dimension — optimizing one silently loads another, twice
  over.** Historical from 2026-08-08 (the self-hosted store meters nothing) to 2026-10-16, when
  the app's data moved to Turso `lazyboy` and its dimensions meter again; it is the reason the
  fallback to Turso was not a flip of one env var. Rows read, rows written, syncs and storage
  each had their own cap, and exceeding any single one blocked every query until the calendar
  month reset. Incident
  one (Aug 3): the eager replica warm was burning the 3 GB syncs quota → replica turned off
  in prod → every scanning read became billed primary rows. Incident two (Aug 6): the
  rows-read counter hit 86% — dominated by `unresolvedContextUris`, a full plays scan +
  per-row contexts probe (~14K billed rows) that ran on EVERY sync call (~1,000+/day across
  the cron tick, the second ~5-min pinger (later found to be the Zenbook's root
  `lazyboy-sync.timer`, which 401s before any read), and the open tab's 2-min refresh), replica-less.
  It was invisible because it is milliseconds on a local file and its cost lives on a
  dashboard nobody re-visits. The rules this bought, of which only the first was dormant while the store was
  self-hosted (all three apply again since 2026-10-16):
  (1) any change that moves traffic between the store and the cache states its expected cost on
  *every* metered dimension before it ships — the model and per-path costs live in
  `docs/READ_QUOTA.md`; (2) **still live and store-independent** — a per-call read may not scan
  a table that grows with history; bound it to the batch in hand (`unseenContexts()`: a new
  context can only arrive via the incoming plays, so check those ≤50 URIs; the full scan
  survives as a once-a-day pass for the 30-day negative-cache recheck); (3) the guard is
  `/api/cron/usage-check` (run daily by `/api/cron/daily`), live again since the 2026-10-16 move
  to Turso `lazyboy` — the real counter, checked mechanically, not a convention about
  benchmarks. Its per-day reconciliation records `_platform_error` every day until its parser
  matches the usage endpoint's shape (READ_QUOTA.md, "The reconciliation"). [Dec 12, 2026: the
  parser fix landed on local main as 2b65faef (lane 70563, Dec 11) and reads the captured body
  (`tests/usage-check-parse.test.ts`); that landing did not deploy it.]
- **If a query is slow, count the rows it SCANS, not the rows it returns.** Both bad ones
  returned little. `searchHistory` is `LIKE '%q%'`, unindexable by construction, so it scans
  `tracks` — ~6 ms against a local SQLite copy but 1,904 ms median (1,383–3,133, n=7,
  2026-08-05) against Turso's primary. It is no longer on the keystroke path: **library
  search matches in the BROWSER** against `/api/search/{library,history}` (db.ts, "The
  client-side search payloads"), and `searchHistory` survives only as the fallback while those
  load.
  `sourceExpr` was worse and is fixed (next bullet). `getPlaysByDay` was the
  third: `date(played_at, '±N minutes') = :day` is the *authority* on which local day a play
  belongs to, but it's a function of the column, so no index can serve it and one day's ~90
  rows cost a full `plays` scan. It now carries a redundant `played_at >= :from AND < :to` in
  raw UTC alongside the `date()` equality — same window, expressed so `idx_plays_played_at` can
  seek it (`SCAN p` → `SEARCH p USING INDEX idx_plays_played_at`). Verified equal rather than
  assumed: identical rows for all 67 days in the store, and a deliberately 1h-off range made 29
  of them disagree, so the check can actually fail (`bench-reads.mjs day` runs both halves). Add the same pair to any new day-scoped
  query — the `date()` half alone is correct and slow, the range half alone is fast and wrong
  at the boundary.
- **A play's "From" is stored (`plays.ctx_orphan`), not derived per read.** The rule — blank
  the source when Spotify reports a playlist context but the song isn't in that cached
  playlist — used to be two correlated `playlist_tracks` subqueries per *output row*, which
  was ~90 % of `getAllTimePlays`. It was also the wrong shape: the answer only changes when a
  playlist is synced, but the expression re-derived it on every render. Now
  `recomputeOrphanFlags()` refreshes the flag exactly when an input of the verdict was
  written, scoped to the plays that write can flip — `{newOnly}` for plays just recorded,
  `{playlistIds}` for playlists whose memberships changed (`storePlaylistTracks`, which runs
  that scope's UPDATE inside its batch so the snapshot it stores never commits without the
  re-judgment and a failed one is redone by the next snapshot-gated sync (finding 7994-4),
  `removeCachedPlaylistTrack`, and the library-list rewrite's purge (and `deletePlaylistFromDb`
  until lane 71613 deleted it with its caller, deletePlaylistAction, finding 70528-1),
  scoped to the ids its `DELETE … RETURNING playlist_id` hands back: the purge also drops
  rows of a playlist in neither the old nor the new list, so the list diff is not the scope),
  `{identities}` when a `tracks` row's name or artist changes (`identityChanges`: the plays
  sharing its old or new identity, from any playlist; `storePlaylistTracks`, `storeSavedTracks`
  and `recordPlays` run it inside the batch that writes the rename, so a failed pass rolls the
  rename back and the rerun redoes both, findings 70114-2 and 70116-2). Nothing purged runs nothing. No write
  path runs the unscoped pass any more (it read 5,102,733 rows at 21,950 plays; it stays for
  the backfill). The predicate starts from the song (own row → `idx_tracks_artist_name` →
  `idx_pltracks_track`, order pinned by `CROSS JOIN`) instead of walking the playlist's
  members. It writes only rows whose
  verdict actually flips, so a steady-state sync writes zero rows. Measured on the live DB
  (medians, n=5): all-time list 63 ms → 8.9 ms and history search 36 ms → 5.7 ms against a
  local SQLite copy, rows identical, 0 mismatches against the old expression across all 6,644
  plays. Against **Turso's primary** the same change was only 903 ms → 705 ms and 546 ms →
  344 ms, and one day's plays did not improve at all (41 ms either way) — the win is real on
  local-speed storage and marginal-to-absent where the backend's own variance swamps it.
  **If you add a way for playlist membership or a track's name/artist to change, call
  `recomputeOrphanFlags` from it, scoped** — no full pass sweeps up a missed one any more.
  With RETURNING, count the returned `rows`: the file client reports `rowsAffected` 0 for any
  statement that returns rows. A `NULL` flag reads as non-orphan, which is
  the same answer the old expression gave for a playlist it couldn't verify, so a missed
  recompute degrades to "shows the playlist name" and self-heals on the next sync.
- **Resume picks up where you left off in a playlist** (`resumePlaylistAction`): it scopes
  plays in that playlist to the most recent session (>3 h gap splits sessions), takes the end
  of the in-order run within it (tolerating small skips, a gap of up to 10 positions) that
  holds the most recent play, or, when that run is a single song (one stray tap), the longest
  run's end, the newest play winning when every run is a single song, and resumes at the next
  track. It matches plays to playlist positions by id **then by `(name, artist)`** so relinked
  ids still count (see the relinking note under Spotify Web API). Auth runs first; then its
  two store reads (`getPlaylistTrackOrder`, `playedTracksInContext`) run in parallel, never
  in one `Promise.all` with the gate. A playlist the store never cached is read live from
  Spotify and written back to the store; the only Spotify write is the play call.
- **`db.ts` query conventions (follow them for new queries — they're in the file header).**
  Everything goes through the user's database (`u.client()` inside db.ts, `forUser(uid)`
  outside it); there is no second client for user data. Keep a scan off every
  render path — Home reads its materialized `meta` payload and the browser filters the search
  payloads, so a new render-path read should join one of those rather than add a scan. Keep
  `INNER JOIN` for `lower(artist)`/`lower(name)` identity lookups so the planner uses
  `idx_tracks_artist_name` (22-24ms vs 82-510ms measured remotely) — but `LEFT` vs `INNER` on
  plays-driven joins is measured indistinguishable, so it's a style default, not a perf rule.
  Cache whole-table aggregates in `meta` (covered by `scripts/verify-derived.mjs`); a write that
  changed a table a cached read serves bumps `meta.write_seq` in the same batch and ends with
  `dropWriteSeqCache()`. Serial reads stack (~20-30ms each against Turso, more over the
  funnel), so dedupe or `Promise.all` them. Never turn a single-session timing against a remote
  store into a rule.

## Multi-user Phase 1: the owner check, the keys, `--user`

- **A database names its owner, and the app checks it on open.** The first use of a database
  for a uid in a process reads `meta.owner_uid`, `schema_version`, `min_reader` and
  `store_epoch` (db.ts, "Clients"). A remote database without them is refused: Rem's `lazyboy`
  needs `scripts/phase1-meta-keys.mjs --user <OWNER_UID> --apply` BEFORE the first deploy of
  this code, or every request fails with "the database has no owner_uid or store_epoch". A
  local file without them is provisioned for whoever opens it first, unless its `min_reader`
  is above the code's schema (refused "updating", nothing written).
- **`.env.local`'s `OWNER_UID` must be production's** when it points at Rem's database. A dev
  server with another uid is refused there ("this database belongs to another user") and
  records an `isolation` event; if `.env.local` also points telemetry at the Zenbook, that
  event lands where the hourly health check reads it and turns it red.
- **A branch's schema never reaches Rem's database from a dev server.** An additive step is
  applied only by production code (`VERCEL_ENV=production`) or on a local file; a dev server
  or a test pointed at a remote database refuses with "waits for the production deploy".
  A **rebuild** step is never applied by request code on a remote database, production
  included: the open refuses with "a rebuild step waits for the migrate script" until the
  migrate script has run (PLAN §4.5), so ship the script run with the deploy. On a local file
  the open applies it and raises `min_reader` before `schema_version`, so the previous build
  refuses that file (finding 70113-1, lane 8594; PHASE1.md).
- **Every store script needs `--user <uid>`** (`scripts/script-user.mjs`), checked before
  it opens anything, and refuses a database whose `owner_uid` names someone else. The
  backstop replay runs for the admin alone. `OWNER_UID` opens `lazyboy` at TURSO_DATABASE_URL
  without reading the app database; any other uid is read from the app database's `users` row
  and opens that row's `db_name`, and an unknown, `provisioning`, `deleting` or `deleted` uid
  exits 2 (lane 71764). With a remote TURSO_DATABASE_URL that row and the friend's database
  come from production's `lazyboy-app` through the Keychain platform token, as `invite.mjs`
  does; with a `file:` one (dev, every test) they are local files (`app.db` beside it or a
  `file:` APP_DATABASE_URL, and STORE_URL_TEMPLATE), so a test never reaches Turso.
  `phase1-meta-keys.mjs` is admin-only too; a friend's `import-extended-history.mjs` needs
  `--window` (the default windows are Rem's gaps), and `bench-reads.mjs` runs only `cold`,
  `sync` and `day` for a friend. The scripts are Rem's: agents never run them for a friend.
- **`OWNER_UID` unset** refuses every sign-in, and the cron, the daily chores and the bench
  answer 503 "no owner", and the health check answers 500 with `reasons: ["store"]`.
- **The per-user cache boxes and memos are keyed by (uid, db_name)**: `seqBox`, the ordered
  plays box, the unique-song throttle, the store-size memo. A new per-request box or module
  memo in db.ts takes the same key, or static check S4 names it.
- **The open's verdict is cached per (uid, db_name) for the life of the process.** A restore
  that writes a new `store_epoch` reaches warm instances only when they restart (a deploy);
  Phase 2 moves a restored user to a new db_name, which is checked afresh.
- **Tests:** `tests/setup.ts` sets `OWNER_UID`; `tests/owner-store.ts` is the owner's store;
  per-user files come from `tests/isolation/user-dbs.ts` (`STORE_URL_TEMPLATE`). A reset keeps
  the four open keys (`resetStore`), since they say whose file it is.

## Measuring a search from the browser (`lb-perf`)

Server logs cannot answer "how long did my search take" — matching runs in the browser against
the client-side index and the rows are painted there, so the only honest clock is the one in
the page. Open `/home?perf=1` once (it sticks; `?perf=0` or clearing `localStorage.lb-perf`
turns it off) and every query logs one console line:

```
[lb-perf] “bitter” rows=6 paint=18ms art1=18ms artAll=18ms stats=276ms index=memory
```

All times are from the **keystroke that produced the query**. A probe still waiting when the
next keystroke lands logs nothing; one that finished first has logged its line, so a burst of
typing can log one line per keystroke. `paint` = rows on screen, `art1` / `artAll`
= first and last album image of the VISIBLE rows (off-screen rows are `loading="lazy"` and never
fetch at all), `stats` = the frame the rows are complete (at once on the payload path, when the
server fallback answers otherwise), `index` = where the query was answered
(`memory` / `idb` / `fetching` / `fallback`; `idb` = the set built from the browser's stored
copy, before the fresh pair landed). A dash means it never arrived — `stats=—` is a failed
fallback search, which is reported rather than waited out. The probe is behind one boolean
read, so with the flag off it costs one boolean read per query; the four data
attributes den-home.tsx renders stay. Implementation: `src/lib/search-perf.ts`, which is
the ablation harness that measured the album-art variants, so its numbers are comparable with
the ones quoted in the commit history.

## The browser's copy of the search payloads (IndexedDB)

Home keeps the last good body of `/api/search/library` and `/api/search/history` in IndexedDB
(`lb-search@<uid>`, `src/lib/search-cache.ts`) and builds the search set from it on mount, then swaps in
the network pair (`lb:index-idb` on /usage when the stored copy got there first). Six rules that
are easy to break:
- **It feeds search, never the day list.** The stored history can be hours old; a day derived from
  it could replace a fresher day the page holds. `setHistory` takes network bodies only. A copy the
  route answered 304 for counts as a network body: the 304 says its ETag (version, epoch, day) is
  the one the route would serve now.
  [Dec 18, 2026, P3 on local `main` only: the segment records follow a narrower form of this rule.
  When every segment the page's manifest lists is held, stored or fetched, and each stored record
  matches the manifest's version, shape and count, the merge is the complete history as of the
  manifest and feeds the day list too (`SegmentHistory`, `lib/search-pair.ts`, Codex review item 11).
  Records that do not all match feed search only.]
- **It is the payloads' validator; the HTTP cache never is.** Both routes answer `private, no-store`
  (multi-user PLAN §6.2 layer 6), so the browser stores nothing and never sends If-None-Match on its
  own; until lane 7659 (audit F2) the routes' 304 branches never ran and every visit downloaded both
  bodies. The record keeps the ETag its body was served with, `PayloadCopy` sends it by hand, a 304
  answers from the copy and a 200 replaces it. The body's `v` cannot stand in for the ETag: the tag
  also carries the store epoch and the UTC day, and rebuilding the day client-side would void the
  library route's day-bucket backstop.
- **The key carries the shape** (`search-shape.ts`, the same token as the Data Cache key and the
  ETag), so a deploy that bumps a shape makes every stored body a miss, deleted on read. Bump the
  token, never reuse it. A stored body also passes the network path's validators or is deleted.
  [Dec 18, 2026, P3 on local `main` only: a history segment's record is keyed by segment as well,
  `slotFor(uid, "history", segment)`, with version `<epoch>.<version>` and `HISTORY_SEGMENT_SHAPE`. The
  segment route sends no ETag, since the version in its URL does that job, and records of segments the
  manifest no longer lists are deleted.]
- **It is per user.** Each user has their own database, named by `userStorageName`; records are
  keyed and stamped with the uid the `(app)` layout renders (`useUid()`), another key clears the
  store, and a body whose `u` is not the page's user is dropped like a network one. The sign-out
  form, the signed-out 401 and a tab that finds another user signed in (`leaveForAnotherUser`)
  delete this browser's user databases (`clearThisBrowser`; the server action's response can't):
  the bare `lb-search` and the page user's by name, other users' only where
  `indexedDB.databases()` can list them (not Firefox before 126, nor when that call fails), and
  the form's `clearStored` also ends storing for the page load: a
  payload still in flight lands after it and would put the copy back. `clearThisBrowser` ends it
  too (search-cache.ts reads `browserCleared()` beside `ended`), so a payload 200 landing after the
  signed-out 401 or `leaveForAnotherUser` is not written back either (finding 8349-2). The signed-out 401 can answer one history segment
  while the months that answered 200 before it, and the library body, wait for the idle parse, which
  would store them after the clear (finding 71761 F1). The form calls `clearStored`
  before `clearThisBrowser`: its clear opens `lb-search@<uid>`, and IndexedDB runs one name's opens
  and deletes in the order they were made, so an open after the delete re-creates the database
  (finding 8319-1). For the same reason, once `ended` is set `openDb` refuses every open but that
  clear's (`clearStored` issues it first): each step of a Home read or write is its own open, and
  the next step of one still running at the submit would come after the delete (finding 8349-1).
- **Every network-built set sets `fresh`.** The mount read can resolve seconds late (a slow or busy
  IndexedDB), and it yields only to `fresh`. The refresh's patch path once set `entries` without it
  (the pair's handler bailed when the history ref was replaced), so a late read replaced the patched
  set with the stored one (L6 review, 2026-10-16). That bail also skipped the pair's whole settle
  step when the patch landed mid-pair: a failed library half got no stored copy and no retry
  (audit F3). The pair (`search-pair.ts`) now supersedes only on a drop or refetch of the history
  request, and settles a patched one on the patched payload (lane 7643). Two patches that wait on
  the same in-flight request each patched the body it delivered, so the second dropped the first's
  plays for the visit (7742-1); a patch now applies to whatever `hist` holds when its wait ends, so
  the second builds on the first (lane 7950).
- **Storage failures are silent misses** (private mode, quota, no IndexedDB): the page then behaves
  exactly as before the copy existed. Sizes and main-thread cost are in the module header.

## Verifying UI with Playwright

- The dev server is usually already running in the background; HMR is reliable now
  that the project is outside OneDrive (see Runtime / dev environment above).
- A signed-out Playwright profile re-auths in the browser: `/login` → "Connect Spotify" →
  "Agree" (the Spotify account stays logged in, so it's two clicks). The app session then
  lasts 30 days; the hourly Spotify token refreshes server-side (Runtime / dev environment).
- Save screenshots to `~/.claude/screenshots/` (user rule), never the project.

## Sizing the signed-in app by screen (Dec 22, 2026)

- den.css grows the root font-size from 1480 px to 125% (2400 px and up), so only rem sizes grow.
  A px size the phone keeps (its 85% root would shrink a rem one) needs an `sm:` rem twin, e.g.
  `text-[13px] sm:text-[0.8125rem]`; `tests/dec22-bigger-screens-pass2.test.ts` fails on a px text
  size left without one. CSS `zoom` on `<html>` was tried and dropped: it scales `100dvh` too, so
  Home and Friends ran taller than the window.
- On a phone the size classes `text-xs` to `text-lg` are the laptop's px sizes (12, 14, 16, 18), not 85% of
  them: globals.css divides those four by den.css's 85% (lane 0770, Dec 24, 2026; `tests/lane0770-phone-type.test.ts`).
  `text-xl` and up, spacing and control heights still take the 85%, and so does an arbitrary rem size
  (`text-[0.8rem]`), which still needs the px form above.
- Write an arbitrary breakpoint in rem (`min-[118.75rem]:`), never px: Tailwind v4 places
  `min-[1900px]:` before the theme's rem breakpoints in the built CSS, so `lg:grid-cols-4` beat
  `min-[1900px]:grid-cols-5` at 1920 px. Media-query rem is the browser's 16 px, not the root's.

## Player simulation (now-playing + track menu)

- **Now-playing must never show stale data.** Use live player state, NOT `recently-played`
  (that's history). `currentlyPlaying()` reads `/me/player` alone (204 → `null` when there is
  no active device). It used to read `/me/player/currently-playing` first, which
  intermittently 204s *during* active playback (right after a track change / slow desktop
  client) and read as "the site doesn't recognize my player"; the `/me/player` fallback still
  reported the track in that window, so since NOW_PLAYING_2S L2 it is the only call (one per
  poll instead of two when idle). It also carries `device.is_private_session` (Spotify lists
  no private-session plays, so Home mints none) and `timestamp`. Whether `/me/player` itself
  ever answers empty mid-playback is unmeasured, so the provider confirms "nothing playing"
  with a second poll before Home finishes the song (REVIEW M3). The bar (`now-playing.tsx`,
  mounted in the `(app)` layout) renders only when a track comes back.
- **A faster steady poll is not how a song change shows fast.** A natural end is predictable
  (duration − progress), so the leader's poll is timed to it and, while Spotify still reports the
  old song, re-asks every 700 ms up to 6 times (`BURST_MAX`), once per song: a song Spotify keeps
  pinned at its end then polls at the 6 s cadence (`lib/now-playing-poll.ts`, finding 70120-1);
  only a manual skip waits on the 6 s cadence from the start. Every steady poll
  is one or two Spotify player calls and a Vercel invocation (Hobby's Active CPU is the
  team-wide limit), so lowering `STEADY_MS` multiplies all three — the costed options are in
  docs/NOW_PLAYING_LATENCY.md. Any server-side memo of `/api/now-playing` (the multi-user
  plan's ~5 s one) must expire at the memoized track's end, or it answers the boundary poll
  with the old song.
- **Add to queue** needs an active device; Spotify 404s otherwise → the action returns a
  friendly "no active device" message. Same dev-mode caveats don't apply (it's your own player).
  A 403 is not a missing device: Add to queue, Play and Play from playlist pass it to
  `playbackError` (actions.ts), as the transport controls do, which reads Spotify's
  `error.reason` (a free account's PREMIUM_REQUIRED names Premium; finding 7898-3, lane 8308).
  Save queue does the same with a 403 or 404 that ends its walk before any song was collected
  (finding 8313-2, lane 8356). A 403 or 404 on the playlist write after the walk is not a player
  error: `saveQueue` rethrows it as a plain Error, so it goes through `fail` (finding 8362-1, lane
  8380), which since Rem's call 3 (lane 72721) shows one of messages.ts's sentences by status
  (`SOMETHING_WENT_WRONG` for a 403 or 404, `TRY_AGAIN_SHORTLY` for a 429) and logs Spotify's
  status and body; until then it showed Spotify's message.

## Reuse, don't recreate (post-refactor)

Shared helpers were extracted — use them instead of re-writing:
`lib/format.ts` (durations/times/day labels), `lib/filter.ts` (`fuzzyFilter`),
`components/album-thumb.tsx`, `components/sort-menu.tsx`, `app/(app)/search-island.tsx`
(the bottom search pill).
The `(app)` pages stream their data (Suspense) so a slow/rate-limited Spotify call never
blocks the whole page — keep that pattern.

## Per-instance server state is invisible across serverless instances

Module/`globalThis` memory is shared only *within one Node process*, not across a
multi-instance deploy (e.g. Vercel). S4's reviewed list in `tests/isolation/static.test.ts`
names every such binding and how it is keyed; two of them here, and one that was deleted:

- **Task registry** (`lib/tasks/registry.ts`) — the instance that polls `/api/tasks/[id]`
  may not be the one that ran the task → progress can 404 in production. (It now sweeps
  finished tasks after 10 min so a long-lived process doesn't leak them, but the
  cross-instance gap needs the Redis/DB swap in ROADMAP Phase 3.)
- **Spotify rate-limit cooldown** (`lib/spotify/client.ts`, `cooldownUntil`) — a 429 only
  backs off requests on the same instance.
- **Playlist cache** — deleted (multi-user Phase 1): one process-wide entry would have served
  one user's library to the next. Any new module-scope state must go on the reviewed list in
  `tests/isolation/static.test.ts` (S4), saying how it is keyed.

The remaining two are acceptable for local/single-instance use. What genuinely *coordinates* across
instances is anything that goes through the DB — notably the token-refresh lock (`meta`
table). When something must be correct multi-instance, put it in the DB, not module scope.

## Background tasks outlive the access token — pass a token getter

A clean reconcile or full library sync can run longer than Spotify's ~1 h access token. Don't
hand a background task a fixed token string — it'll 401 mid-run. Pass a `TokenSource` getter
(`refreshingToken()` in `actions.ts`; `startLibrarySync` and the cron route build the same
getter from `getValidAccessToken`) so the client refreshes through the shared lock as
needed. Interactive request-path callers still pass the plain string (fresh for the request),
except Save queue: its walk mutes the device and can run past a minute, and the request's token
can have only 60 s left, so it takes `refreshingToken()` too (finding 8024-2, lane 8055).

## Tab switching: the last choice decides, and Next 16.2's router queue is patched

Rem, Oct 26, 2026: a run of ←/→ ended on Playlists seconds after his last ← had brought Home
back, while he typed in Home's search. Two causes, either one enough (lane 0597):

- **The handler moved from the committed route.** `chrome.tsx` computed the next tab from
  `usePathname()`, which only moves when a navigation commits. While Playlists was still loading,
  a second → pushed Playlists again and a ← on Home was dropped as "already at the left end"; the
  first push was never cancelled and landed ~2 s later. Presses now move from the place the
  person last chose (`lib/tab-nav.ts`); a ← back to the page on screen navigates to it, which is
  what makes Next discard the push still loading. The highlight moves at the press, focus follows
  the choice (so Enter opens it, not the tab left behind), and the page on screen is `inert`
  while the choice loads (`data-lb-page` in the layout, at most 8 s), so no click or key acts on
  a page the person has left.
- **Next 16.2's router queue keeps a navigation it was told to drop.** When a discarded action
  (a navigation, or a server action a navigation superseded) settles, `runRemainingActions`
  advances `pending` past the navigation that replaced it; the next dispatch finds the queue idle
  and does not discard that navigation, so it settles after the newer one and becomes the
  router's state without being on screen. The next server action renders it, because
  server-action-reducer returns `state` when nothing was revalidated, and on Home server actions
  run on mount, on refresh and while typing before the search index loads. Measured with the
  handler fixed and the queue not: 7 of 40 randomized runs committed Playlists after the last
  key, six of them through a server action whose POST went to `/playlists` while Home was on
  screen. Next 16.3.0 fixed it upstream;
  `scripts/patch-next-router-queue.mjs` applies the same change to the installed 16.2.x on every
  `npm install` (`postinstall`), to `dist/` and `dist/esm/` (the client bundle's copy). A Next it
  does not recognise fails the install; from 16.3.0 on, delete the script. A node_modules cloned
  instead of installed is unpatched until the script runs. `chrome.tsx` also sends the person
  back when a place they left commits, replace and no scroll, as the second line.

Known answers: `tests/tab-nav.test.ts` (the steps), `tests/next-router-queue.test.ts` (the queue,
patched and not). In a browser, against a production build: `node tests/rehearsal/late-actions.mjs`
(each cause on cue, plus the Save-queue bubble a finished save used to close); on today's code
before the fix it failed 9 of 12 runs, after it 12 of 12 pass.

## Server actions must rethrow Next's control-flow errors

`getSpotify()` handles a dead session by calling `redirect("/login")` — which works by
**throwing**. A server action that wraps it in `try/catch` and maps the error to a result
turns that redirect into a literal `"NEXT_REDIRECT"` error toast. Every catch that can see
`getSpotify()` (or anything else that may `redirect()`) starts with
`unstable_rethrow(e)` from `next/navigation` — see `fail()` in `(app)/actions.ts`. Keep
that line first in any new action's catch.

## The budget meter and its modes (`src/lib/budget/`)

ARCHITECTURE.md "The budget" has the design. What bites:

- **The health check turns red (500, e-mail through cron-job.org) for two budget reasons.**
  `budget`: `app_meta.budget_mode`, or any dimension in the latest daily record, is economy or
  freeze (the chores write the record before the mode, so a failed mode write leaves only the
  record saying it), i.e. some dimension's projected month is
  past 60% of its hard limit (or was, and has not fallen to 50%); `/usage`'s budget table says
  which. `meter`: `cpu_meter` has not been written for six hours, or ever. Every cron tick is
  metered, so a quiet meter means the meter is broken (or the telemetry store refuses it), not
  that nothing ran.
- **The meter reads Next's request scope through a Next-internal module**
  (`next/dist/server/app-render/work-async-storage.external`, the store `after()` itself uses).
  A Next upgrade that moves it leaves the meter recording nothing, never failing a request; the
  `meter` reason above is how that shows. Checked on a local `next start` of Next 16.2.6:
  routes and pages land with their app paths (`/api/now-playing`, `/home`).
- **Module state in request-meter.ts lives on `globalThis`.** Next loads one copy of a module
  per server bundle (route handlers and pages apart). With module-level state, the first page
  after a route recorded a second `(boot)` row holding all the process's CPU so far (seen on
  `next start`, Oct 16). `tests/budget-meter.test.ts` re-imports the module to hold this.
- **The meter errs high on purpose.** Overlapping requests on one Fluid instance each count the
  CPU they shared; bytes are the uncompressed body; a flush whose answer was lost after the
  store committed is counted again. A request's own row cannot hold its `after()` work: Next
  starts every `after()` callback at once when the reply closes, the meter's (registered at the
  gate, so first) reads the CPU before the others run, so cron-job.org's tick and the
  background scans were missing from every row. Each finish now tops the rows up to the
  process's own CPU total as `(unattributed)`, short of the oldest request still in flight, so
  that work, the CPU before each gate and the routes that pass no choke point (Auth.js's own
  routes, `/login`, the legal pages) are counted by the next finish on the same instance; their
  invocations are not (`/api/build`, which the polling tab calls at most every 5 minutes, meters itself), and an instance retired straight after its last request
  takes that request's `after()` CPU with it. The calibration factor in `budget.ts` is where lane 05's
  dashboard reading corrects what is left.
- **The month is the UTC calendar month.** Turso resets on it. Whether Vercel Hobby counts a
  calendar month or a rolling 30 days is not settled here; lane 05 reads it off the dashboard.
- **Economy and freeze do not touch track changes' now-playing polls.** The now-playing floor
  holds scheduled polls (the track-end poll, bursts, backoffs) but a kick (the tab coming back, an in-app player
  action) polls at once. Only the ambient timers, focus returns and, since lane 7658, Home's
  song-change history refresh follow `/api/sync`'s interval: that refresh (at once and 4 s later
  in normal) waits until the interval has passed since the last refresh (`trackChangeRefresh`
  in sync-interval.ts), and in freeze `refreshHistoryAction` harvests nothing, as `/api/sync`
  does; the cron tick alone captures.
- **Freeze stops the cron's library rescans, including a never-scanned library.** A new user's
  first scan then comes from the playlists page's own kick (`/api/playlists/sync`), which the
  modes do not gate for an empty store. For a store that has synced before, that kick answers
  `skipped: "frozen"` in freeze too (`startLibrarySync`, finding 70145-1, lane 70183); in normal
  and economy only its own 2-hour age gate holds it. After a "frozen" answer the tab's kick
  holds (an empty store's excepted) until a `/api/sync` reply no longer says `skipped: "freeze"`,
  so a frozen store costs a tab one such POST, not one per visit past the kick's 60 s cooldown
  (`holdLibraryKick` in sync-interval.ts, finding 70155-2, lane 71543).
- **Adding a telemetry table** means adding it to `TELEMETRY` in
  `ops/zenbook-meter/meter-proxy.test.mjs` (its oracle) and to `resetStore`'s list in
  `tests/adversarial/helpers.ts`. Neither table name may end in a core table's name after a
  keyword (`meta` is core; `cpu_meter` is not).

## The meter's core fence (`ops/zenbook-meter/meter-proxy.mjs`)

Once the app's data lives on Turso, the Zenbook's sqld keeps the telemetry tables and a frozen
copy of the old core tables. Anything still pointing core statements at it — a tab pinned to an
old deployment, a dev server on an old `.env.local`, a script — would write plays or a rotated
Spotify token where nobody reads them, silently. While `/srv/lazyboy-sqld/FENCE_CORE` exists (`~/lazyboy-sqld/FENCE_CORE` is a link to it; `rm` the real file) the
meter answers **503** to any request carrying a statement that names a core table after
`FROM`, `JOIN`, `INTO`, `UPDATE` (`UPDATE OR IGNORE` too), `TABLE`, `ON`, a comma in a `FROM`
list (also after a join's `ON` or `USING (…)` constraint, `JOIN c ON 1 = 1, plays`; an
`ON CONFLICT`, `ON DELETE` or `ON UPDATE` starts no list) or `table_info(`, the schema and name quoted or not (stored SQL resolved, comments and
string values stripped, so `'--'` in a string is text and `'rows from plays'` is not a table;
an unresolvable `sql_id` is fenced too) and logs it as `fenced` in the query log.
Stored SQL is followed across a stream's requests by baton, so an id is judged by the text it
holds when it runs; a stream opened before the meter restarted is unknown and its ids are refused.
A POST body the fence cannot read (malformed, a shape hrana does not document, over 175,000
protobuf fields or JSON objects and arrays, or over 256K characters of SQL) is answered 503 as well. With the fence on or off, a
body over 8 MiB is answered 413 (the largest flush the app can send is 3.1 MB).
Telemetry passes; `client_metrics.meta` is a column, but a bare `meta` or a single-quoted bare
word (`'plays'`) right after `ON` or `DISTINCT FROM` reads as a table and is fenced
(`JOIN client_metrics c ON meta = a.path`), so write `c.meta` there. `touch` turns
it on, `rm` off, no restart (`FENCE_FILE` overrides the path). A 503 from the store, surfacing as
a store error in something that should not talk to the Zenbook any more, is this fence working:
repoint the caller, don't remove the file. Adding a table: put it in `CORE_TABLES` there if it
is core data, and `meter-proxy.test.mjs` (in `npm test`) re-checks every SQL statement in
`db.ts` against the classifier. **The fence is ON** since 2026-10-16 07:50 UTC (lane 1903).

## Backups hold no Spotify token

`~/lazyboy-backup/backup.py` on the Zenbook backs up Turso `lazyboy` (its `/dump`, with a
read-only token), the Zenbook's sqld file and the backstop recorder every night at 04:40 New
York time (quota-forensic/BRIDGE.md, "The nightly snapshot"). Every copy has `meta`'s
`spotify_tokens%` and `lock:%` rows deleted before it is compressed. A store restored from a
backup therefore has no token: the cron answers 503 "no token" and capture stops until Rem signs
in, and the restored `meta` count is short by those rows. That is the design, not a broken
restore. `turso db create --from-file` refuses a SQLite file that is not in WAL mode; set
`journal_mode=WAL` and checkpoint the restored copy first.

## Never let the store compress with brotli (the 26-second query)

Every store query rides `makeStoreFetch` (`src/lib/store-fetch.ts`), which pins
`accept-encoding: gzip`. That header is load-bearing: Node's fetch otherwise advertises
brotli, the funnel in front of sqld honours it, and the **Zenbook** pays the compression —
which is quadratic in how it feels. Interleaved A/B/A/B against the primary, median of n=5:

| query | default (`br`) | `gzip` | `identity` |
| --- | --- | --- | --- |
| history payload's plays scan (16,375 rows) | **26,436ms** | 648ms | 470ms |
| library payload's member scan (7,087 rows) | **8,479ms** | 367ms | 188ms |
| one-key `meta` read | 58ms | 26ms | 24ms |

Same SQL, same rows: it is all compression CPU on a laptop. Left alone it took production
down on 2026-08-22 — 26s blew the 15s per-attempt timeout, the retry threw (below), so
`/api/search/history` answered **500** and Home fell back to a library-only index in which
every song and artist read "Never played". Symptom in the wild: `TypeError: Response body
object should not be disturbed or locked` on that route, and `/usage` showing Home opens with
`data-rendered` but no `history-ready`. `gzip` and not `identity` because the body still
crosses the internet to Vercel.

## The store fetch must rebuild its Request per attempt

hrana calls `fetch(request)` with a **Request object** whose body is a one-shot stream, so
re-issuing the same object throws `Response body object should not be disturbed or locked`
(undici's `extractBody`, reached through Next's fetch patch) instead of retrying. That made
the DNS-blip ladder unreachable for every store query — they are all POSTs. `makeStoreFetch`
buffers the body once and builds a fresh Request per attempt; `tests/store-fetch.test.ts`
pins it. Don't "simplify" it back to passing `input` through.

## A statement's args must be exactly its parameters

A local `file:` database binds the args it is given, ignores the ones the SQL does not name and
leaves a parameter with no arg NULL. sqld and Turso refuse both (`ARGS_INVALID: ... too many
parameters, expected 1 found 2` / `value for parameter :b not found`; Turso cloud: `Number of
arguments mismatch`). On Oct 22 Phase 3's claim batch handed one shared args object to statements
that each used part of it: 2,200 tests passed, and every production tick threw at the claim
(lane 23). So each statement gets its own args object with exactly its names, and the suites'
client applies the rule (`tests/stubs/libsql-client.mjs`, aliased in `vitest.config.ts` and
preloaded into the scripts a test spawns; the cases, measured on sqld, are `tests/turso-args.test.ts`).

## Simplified vs traditional Han are different strings

The same song is in this store twice under two scripts, because Spotify hands the title out
both ways depending on the release you reached it through — verified 2026-08-22: "Ada Zhuang"
has both `两个人的回忆一个人过` and `兩個人的回憶一個人過` as playlist members, and the title
Rem searched (`再见只是陌生人`) was in his library only as `再見只是陌生人`. So **every name
match folds first**: `hanFold` (`src/lib/han-fold.ts`), used by Home's song/artist search,
and by `fuzzyFilter`. It folds traditional → simplified, the direction that is nearly 1:1.

`han-fold.ts` is GENERATED by `scripts/gen-han-fold.py` from ICU's `Hant-Hans` transform
(`uconv`, icu4c) — don't hand-edit it, and note the three traps the generator now guards:
uconv may drop or substitute an unassigned code point (ICU 78.3 drops none, lane 70460), so
records are keyed by codepoint, not line order,
and a few simplified variants are outside the BMP (`㠣` → `𫵷`), so the table must be built by
code point — indexing the paired strings by code unit desynchronised it and mapped `見` to
`蜗`. Both are pinned in `tests/han-fold.test.ts`. Third, `hanFold` maps one step, so a
target that is itself a key breaks idempotence: ICU's `Hant-Hans` maps `苧` → `苎` and `苎` →
`苧`, so `苧麻` and `苎麻` never matched (finding 8039-1). The generator drops a chained pair
whose reverse is ICU's `Hans-Hant` mapping (`苎` → `苧`), follows any other chain to its end
(`薴` → `苎`), and refuses a table with a cycle left; `tests/lane8059-han-fold-known-answer.test.ts`
checks idempotence over every code point. Cost: 18.6 KB raw / 13.4 KB gzipped in the
client bundle.

What this does NOT do: merge the two spellings into one song. They remain separate identities
in the store, so their play counts and playlist memberships stay separate — search finds both,
and the rows read as two songs.

## POSTs are never blind-retried

`client.ts` retries network errors/timeouts — but only for GETs and playlist PUT/DELETE:
never a POST, and never a `/me/player` call other than a GET (a re-sent play restarts the
track, a re-sent seek moves the head back). A timed-out
POST may still have been applied by Spotify, and the POSTs here aren't idempotent
(add-items again = duplicate tracks; create-playlist again = a second playlist;
next-track again = double skip). GET and playlist PUT/DELETE re-send safely. Don't "fix" a flaky POST
by adding it back to the retry loop.

## Dead playback contexts are negative-cached

`contextName()` returns `null` for 403/404 (dev-mode forbidden / deleted) and, with no
Spotify call, for a URI that is not a playlist, album or artist; the history sync records those as a `contexts` row with `name = NULL` — that row is what stops
the same dead URI being re-fetched on *every* sync (displays fall back to the context type
via `COALESCE`). Transient failures throw instead and stay unresolved for the next sync.
The cache is self-healing: negative rows carry a `checked_at` and are re-tried after ~30
days (`NEGATIVE_RECHECK_MS`), never-seen contexts always first — so if the app ever leaves
dev mode, names fill in on their own within a month. No manual cleanup.

## A revalidating server action refreshes the page you are on

`mergeAction`, `startCleanAction`, `saveQueueAction` and `saveCompareDiffAction` call
`revalidatePath("/playlists")`. Called from Home's dock, the answer carries
`x-action-revalidated: 1`, and Next's client then refreshes the page being viewed (`/home`)
in place (`server-action-reducer.js`: `FreshnessPolicy.RefreshAll`): Home's server render runs
again and its tree is reconciled, right as the sheet leaves. Two things followed from that,
both recorded by lane 0598 (2026-10-26): the greeting, drawn with `Math.random()` per server
render, swapped under the leaving sheet (it is now kept per mount, `home/stable-text.tsx`), and
in two of the first runs a long frame right after the action answered (199 and 233 ms) let the
old timer-based exit unmount the sheet before it had played (at opacity 0.89 and 1.00). Anything on Home that must hold still through a dock action has to
survive a same-route refresh, and a dock exit ends on its own transitions (`exitDone`).

## Deployment skew + stale tabs

**No pinning in production today** (multi-user PLAN §10.2, security §5). Skew Protection is a
Vercel Pro feature and the team is on Hobby; production shows no pinning (no `dpl=` marker in
`/login`, no `__vdpl` cookie). So after a deploy an open tab's requests reach the NEW
deployment, and old deployments answer only on their protected deployment URLs. The probe
below still matters (it is what would catch pinning if it ever came back, and it bounds how
long an old bundle keeps calling new routes), but a hit from an "old deployment" in the
meter's log, or a fence 503, means someone reached a protected deployment URL or a dev server
or script on an old `.env.local`: worth a look, not a wait. The pinned-tab case described here
is the mechanism as it was measured on Aug 7-8, under a pinning setup production does not run.

A deploy does not reach an open tab until that tab reloads, so a tab left open keeps
executing the old bundle — and calling whatever the old code called — indefinitely. The Aug 7→8 burn was first blamed on one always-on tab on a pre-fix build; the forensic withdrew that: the ~2.55M rows an hour came from one ~5-minute burst each hour, the hourly cron library sync's full rewrite (`docs/quota-forensic/PREREG.md`, "The burst decomposition"), and a bottom-up model of an idle old-build tab reaches about 65% of that rate (`docs/quota-forensic/OLD_BUILD_COST.md`). A stale tab is still a real cost class. The guard closes the
window to minutes. `next.config.ts` mints a `NEXT_PUBLIC_BUILD_ID` (Vercel's commit sha; a
timestamp locally) and inlines it into both bundles; the tab compares it against the server's
and `src/lib/build-skew.ts` decides when to reload itself.

**It reads two sources, and the difference between them is the point.** `/api/now-playing`
returns the id on every 200 reply (its 503 and 429 carry none, and the poll reads no body from a non-OK reply), so that beacon is free — it rides the 6s poll the app already
makes. But **Vercel skew protection pins a client's requests to the deployment that served
it**, which is what kept the burner tab on pre-fix server actions for a day: a pinned tab's
poll answers with the pinned tab's *own* id, so its "match" means nothing and that beacon
alone would never fire. The escape is the cookie that does the pinning. At most every 5 min,
whichever tab is polling (the leader — a starved visible follower takes the lead — or a
follower's one-off refresh; no second timer) also fetches `/api/build` with `credentials: "omit"`; no cookie goes out, so the request lands on the *current* deployment
and its answer can be believed. Hence the asymmetry in the decision module: an authoritative
match clears the streak, a poll match clears only a streak no probe has contradicted, and a
probe saying "stale" while the poll says "current" is not a tie — that divergence *is* the
pinned-tab signature and counts as mismatch. `/api/build` is deliberately unauthenticated
(a request with no credentials is one no session can attach to) and must stay free of auth
and DB work; a tab hits it for as long as it stays open. Other tabs read both ids off the
poller's broadcast, with two rules for multi-tab use (review K1, 2026-10-03). A relayed probe
answer carries `authAt`, when that probe ran, and is dropped after 10 min — re-stamped as
fresh on receipt, a hidden old leader's pre-deploy probe reload-looped a fresh tab for hours.
And a relayed MISMATCH, poll or probe, never counts on the sender's word: the sender may be
the stale tab (its pinned poll and its recent pre-deploy probe both report its old id), so it
makes the receiving tab probe for itself, and only once its own probe has seen a mismatch do
relayed mismatches feed the streak (`relayedReading`).

Note (2026-10-16, multi-user PLAN §10.2): Skew Protection is a Pro feature and the team is on
Hobby; production showed no pinning at the store cutover. On Hobby an old tab's requests reach
the newest deployment, and an old deployment answers only on its own protected URL. The
pinned-tab handling above is kept for a plan that pins.

The three brakes each cover a different failure, so don't tighten them casually: a mismatch
must hold **continuously for 3 min**, because a deploy mid-propagation serves old and new
replies alternately and a *fresh* tab seeing that flap must not reload; **one reload per
10 min** per browser (localStorage stamp), because a beacon that could never agree would
otherwise reload-loop; and a reload is **deferred while the tab is visible and was touched in
the last 60 s**, so nobody's page is yanked mid-use — the streak keeps running and it fires
at the next idle or hidden moment, and a hidden tab (the expensive kind) reloads immediately.
End to end a pinned stale tab reloads within ~3–8 min of a deploy (probe cadence + debounce),
including a visible follower whose leader is hidden. Known answers, including the pinned case
and its control: `node scripts/test-build-skew.mjs`; the multi-tab wiring, simulated against
the real helpers: `tests/build-skew-tabs.test.ts`.

## The now-playing localStorage cache must never resurrect a dead session

The chip's cross-tab cache (`lb-nowplaying` in localStorage) exists so a brand-new tab can
paint what a sibling tab polled seconds ago. Left unaged, it painted whatever the LAST tab
ever observed — a tab reopened a day later showed yesterday's song as "playing now", and the
stale state flowed into Home's instant-handoff as if freshly observed: `lastPlayingRef` got
`seenAt = now` at mount, so when the first live poll returned a different track, the handoff
"finished" yesterday's song as a play stamped with the reopen time (等一個人 5:37 PM,
2026-08-19). The staleness guard was laundered at birth — the entry's own `at` timestamp was
old, but nothing checked it. The seed now only applies when the cache entry is under 30s old
(`CACHE_MAX_AGE_MS`); anything older waits ~1s for the live poll. Every handoff verdict
(`commit`/`stale`/`skip`/`no-today`/`never-played`/`private`/`pending`, `HandoffVerdict` in
`src/lib/handoff.ts`, with the gap/progress/source it judged) beacons to
`client_metrics` as `handoff` — the mint happens purely in the browser, so without that
breadcrumb a phantom row is undiagnosable from the store.

A sign-out must not resurrect it either: the cache key is per user (`lb-nowplaying@<uid>`), and
a poll or play/pause landing between the sign-out form's clear and the redirect used to write
the signed-out user's song back. `clearThisBrowser` sets `browserCleared()` for the rest of the
page load and the provider's cache write checks it (finding 7806-4, lane 7952), the same guard
search-cache's `ended` is for the search copy.

## Production security

See `docs/SECURITY.md` before any public deploy. The data is a database per user, reached only
through `forUser(uid)` after `requireUser()` (multi-user Phase 1); until Phase 2's app database,
the one user it knows is `OWNER_UID`. `/api/cron/sync` is **fail-closed** — it takes
`CRON_SECRET` (the Zenbook's timer, Vercel's cron) or `CRON_SECRET_EXT` (cron-job.org), each
compared only when set; an unset secret matches nobody, so a scheduler holding it won't run
until it's configured (`src/lib/cron-auth.ts`). Baseline security headers are in `next.config.ts`.

---

**Related:** [ARCHITECTURE](ARCHITECTURE.md) (the design these traps sit under) ·
[CONVENTIONS](CONVENTIONS.md) · [SECURITY](SECURITY.md) · the repo root `AGENTS.md`
(Next 16 API notes) and `CLAUDE.md` (project overview).
