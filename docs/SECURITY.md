# SECURITY.md

Security posture and the checklist to clear before a public production deploy. The data is a
database per user (multi-user PLAN §4), named by each user's row in the app database
`lazyboy-app`, which also holds every user's Spotify tokens encrypted under `TOKEN_KEYS`
(Phase 2); the runbooks for a token-key rotation, a restore, a rollback and a suspected
cross-user exposure are at the end.

## Already in place

- **Tokens never reach the browser.** The Spotify access/refresh tokens live in the DB
  (source of truth; the Auth.js JWT cookie is kept lean) and are only read server-side
  (Server Components, actions, route handlers). `src/lib/session.ts` is `server-only`.
  One exception: when the sign-in's token write fails, the tokens stay in the session cookie
  until a later request moves them to the DB. That cookie is Auth.js's encrypted JWE
  (A256CBC-HS512) and httpOnly, so no script on the origin can read them.

  This bullet was aspirational until 2026-08-11 and the audit that day caught it. The session
  callback set `session.accessToken`, and **everything on the `Session` object is serialized to
  the browser by Auth.js at `GET /api/auth/session`** — so any authenticated request to that
  endpoint, i.e. any script running on the origin, got back a live Spotify token with all 13
  scopes, the modify ones included. With no CSP shipped yet, that turned any XSS from session
  theft into Spotify account takeover. Nothing client-side ever used it (the app mounts no
  `SessionProvider`).

  The token now travels server-side only, via `spotifyAccessTokenFor(uid)` in `src/lib/auth.ts`,
  or `readSpotifyAccessToken(uid)` beside it, which getSpotify uses (the same read without the
  swallow: a failed store read rejects instead of answering undefined, so a store blip is never
  a trip to /login): both read the request-scoped token box that the jwt callback already
  populated — the same read the session callback used to make — so there is no extra DB round
  trip. **Call either after `auth()` in the same request**, never in parallel: the jwt callback
  is what refreshes an expired token and publishes it. Refresh itself stays centralized
  (rule 3) — these are bare accessors, not a third token path.

  The invariant is enforced by the type, not by discipline: `accessToken` is gone from the
  `Session` interface in `src/types/next-auth.d.ts`, so `session.accessToken` is now
  `TS2339: Property 'accessToken' does not exist on type 'Session'` (verified). Adding any
  field to that interface publishes it to the browser — treat it as a public API.
- **Every entry point takes its user from `requireUser()`** (`src/lib/require-user.ts`), the
  only source of a uid for a request: pages redirect (to `/login`, or to `/reconnect` when the
  session's Spotify grant is gone), routes answer 401 with the signed-out marker (or 503 when
  the identity check cannot run), actions answer `{ ok: false }`. A session whose Spotify
  grant is gone is refused everywhere. `/api/now-playing` answers `{playing:null}`;
  `/api/build` is deliberately public and carries no personal data. Also public, reading no
  user data: `/` (a redirect to /home), `/reconnect`, `/signed-out`, `/privacy` and
  `/terms` with the legal pages' layout, the root layout and the `login` action (it starts a
  sign-in). `/login` and Auth.js's own `/api/auth/*` routes are public too: they take no
  `require*User()` gate, run the identity check in the jwt callback (`src/lib/auth.ts:249`) and
  read only the cookie holder's own token row after it (:256); `/login` uses the answer only to
  send a live session on to /home. The
  census (`tests/isolation/entry-points.test.ts`) and the authorization map
  (`docs/multi-user/AUTHZ.md`, every entry point against twelve principals through the real
  Auth.js) fail on an entry point nobody accounted for.
- **A tab never acts for another account** (lane 0780). The cookie names whoever signed in last
  in the browser, so a tab opened as A would act as B once B signs in there. Everything that
  changes something therefore also takes the uid its page was rendered for and compares the two
  before any read or write (`src/lib/tab-user.ts`): an action takes it first and calls
  `requireTabUser(pageUid)`, a route reads it from the `x-lb-page-user` header with
  `requireRouteTabUser(req)`, and the Log out and Disconnect forms post it. On a mismatch, or
  when a call names nobody, nothing happens for B and the tab reloads as B with one line
  (`lib/tab-action.ts`, `leaveForAnotherUser`). `/api/metrics` drops the batch instead, also when it
  names nobody; the error page's report names its tab's user like every other (`tabUser`).
  A playlist's page is a read that can go to Spotify and be stored, so it asks too: Next's own
  fetches of a page name the tab's user (`nameRouterFetches`), and a playlist asked for by another
  account's tab reads nothing and reloads the tab (`tabIsTheirs`). A page opened by its address
  names nobody and is read for whoever is signed in.
  From a page that is A's own (a playlist, a friend's page, `/admin/*`, `/usage`) the tab goes to
  Home instead of reloading in place, which would read A's playlist with B's Spotify access.
  The page's uid is the one the tab was opened with, for as long as it is open: a
  `router.refresh()`, or an action whose request renewed the session cookie, renders the layout
  again for whoever is signed in by then, so `UserProvider` keeps the first uid and reloads when
  another arrives. That holds for the whole document, also when the shell goes (a legal page) and
  comes back as B's: Next still has A's pages for Back (`openTabFor`). The walks in a real browser
  are `tests/rehearsal/tab-user.mjs` and `review-72787.mjs` (Back).
  `tests/isolation/tab-user.test.ts` fails on a new action (in any file under `src`, or one
  function of it) or changing route that does neither.
  Two exceptions as of Dec 24, 2026: the `friends/` actions, whose same check is on branch
  `ui/72740-friends`, and Home's reads (`history-actions.ts`), which change nothing.
- **The session names its user, checked on every request** (multi-user Phase 1): the cookie
  carries a uid, a session epoch and `auth_time`; the identity check refuses a cookie with no
  uid or no sign-in time (`auth_time`), an unknown uid, a user whose status is not signed-in, a stale epoch, a sign-in over
  30 days old (or stamped more than 5 minutes ahead), and, while `SIGNUPS=owner` (the
  default), anyone but the admin.
- **A database names its owner.** The first open of a user's database in a process checks its
  `meta.owner_uid` against the uid asking, before any read result is used or any write is
  sent; a mismatch is refused and recorded as an isolation event, which turns the hourly
  health check (`/api/cron/health`) red. Cached reads carry the uid in their key and its stamp
  on their value (`src/lib/user-cache.ts`); the search payloads carry it in their ETag and body
  and are served `private, no-store`; browser storage names carry it, and sign-out clears them.
- **Every page that reads personal data gates for ITSELF**, before its first read. The `(app)`
  layout's `redirect()` is chrome, not the gate: Next renders a layout and its page in
  parallel, so a page under a redirecting layout still runs its fetches and still flushes its
  flight payload into the body of the 307. Measured 2026-08-11 — an unauthenticated
  `curl https://lazy-spotify.vercel.app/playlists` returned 70KB carrying every playlist name
  and cover URL next to `location: /login`; `/home` carried track names, artists and per-day
  play counts; `/usage` carried the ledger. The gate must not sit in a `Promise.all` with the
  reads either, or they run anyway. Two pages carry no gate by design: `/friends`, a
  prerendered constant with no user data (gate it when it gains any; the census,
  tests/isolation/entry-points.test.ts, says so), and `/kbtest`, a dev-only fixture that is
  `notFound()` in production.
- **Centralized token refresh** in `src/lib/auth.ts` (no scattered token handling).
- **No SQL injection.** All libSQL (`@libsql/client`) queries bind their values (`:name`/`?`); the one exception, the
  browser's timezone offset in db.ts's `localDay`, is clamped to an integer in [-720, 840] before it is inlined.
- **Cron auth (fail-closed).** Every `/api/cron/*` route (`sync`, `daily`, `usage-check`,
  `store-bench`, `health`) is session-less; each requires `Authorization: Bearer $CRON_SECRET`,
  checked in constant time (`src/lib/cron-auth.ts`: `cronAuthorized`; `cronCaller` for the
  sync and health routes, which also accept cron-job.org's `CRON_SECRET_EXT`). An unset secret matches nobody
  (it does not wave callers through): an unset `CRON_SECRET` refuses every caller of `daily`,
  `usage-check` and `store-bench`, while `sync` and `health` still take a set `CRON_SECRET_EXT`,
  so no cron route can be triggered anonymously in a misconfigured deploy. `store-bench` returns timings and the store's host, never a token.
  `/api/cron/sync` and `/api/cron/health` also take `CRON_SECRET_EXT` (cron-job.org's, `cronCaller()`); sync answers it
  a bare `{"ok":true}` before the tick runs (in `after()`), and does at most one tick per 90 s
  whoever calls (docs/ARCHITECTURE.md).
- **`CRON_SECRET` holders.** A rotation must update every copy, or that caller 401s silently:
  Vercel production env (`CRON_SECRET`, Sensitive: write-only, redeploy to apply); the Mac's
  `.env.local`; the Zenbook's `~/lazyboy-cron/env` (the 2-min `lazyboy-cron-sync.timer`). The
  cron-job.org job's header held a pre-2026-08-10 `CRON_SECRET`; it gets `CRON_SECRET_EXT` instead.
  `/etc/lazyboy-sync.env` (the root `lazyboy-sync.timer`) holds a pre-07-01 secret and is
  slated for removal, not update (burn lazyboy-review 2026-10-03, Z1/Z2).
- **`CRON_SECRET_EXT` holders:** Vercel production env (`CRON_SECRET_EXT`, Sensitive) and the
  cron-job.org job's `Authorization` header. Nowhere else: it opens `/api/cron/sync` and `/api/cron/health` (`cronCaller`), no other route.
  It must differ from `CRON_SECRET`: set to the same value, it passes as the Zenbook's and opens every cron route, and `/api/cron/health` answers 500 with reason `cron-secrets` while the two are set and equal.
- **`APPROVER_SECRET` holders** (lane 71775, Dec 19, 2026): Vercel production env
  (`APPROVER_SECRET`, Sensitive) and the Zenbook's `~/lazyboy-approver/env`, which the approver
  sends as `x-approver-secret` to `/api/admin/requests` (`src/lib/approver-auth.ts`: SHA-256 of
  both sides compared in constant time; unset or under 32 characters answers 503 to everyone).
  It opens the join requests alone: their list by state (id, name, e-mail, time, state) and the
  moves of `src/lib/request-states.ts`, `approve` among them, which reserves a place (six at most)
  and creates the friend's `lb-u-<uid>` with the runtime's `TURSO_PLATFORM_TOKEN`. No token,
  users row or listening data is in any answer. A leaked copy lets its holder approve requests
  into the free places (each still needs its address on Spotify's list to sign in); rotate both
  copies together.
  [Lane 71796, Dec 19: under the default `APPROVAL_CHANNEL` push the secret no longer carries Rem's
  decision. `rem_ok` and `reject` answer 403, and GET lists only `rem_ok`, `allowlisted` and
  `allowlist_blocked`, the requests Rem already approved on `/admin/requests` (his session and the
  admin flag). A leaked copy then lets its holder finish only what Rem approved, not approve a
  stranger or read the waiting requests' names and e-mails. The sentence above holds again under
  `APPROVAL_CHANNEL=email`.]
- **The ntfy topic** (lane 71796): `~/lazyboy-approver/ntfy_topic` on the Zenbook (mode 600) and
  Rem's phone. ntfy.sh calls the topic "essentially a password": a holder can read and send its
  pushes. A push carries a count of waiting requests or a fixed block line, never a name, an e-mail
  or a decision; the tap opens `/admin/requests`, which needs Rem's own session.
- **The dashboard session** (lane 71796, robot mode): `~/lazyboy-approver/spotify-state.json` and
  `spotify-ua.txt` on the Zenbook (mode 600), Rem's whole Spotify web session. Never in a backup:
  `ops/zenbook-backup/backup.py` reads nothing under `~/lazyboy-approver`
  (tests/lane71796-approver-push.test.ts pins it). Rem's password never goes to the Zenbook
  (`ops/zenbook-approver/login-on-mac.mjs`).
- **The tick lease** (`/api/cron/lease`, `src/lib/tick-lease.ts`, lane 71797). It answers only
  `Authorization: Bearer $TICK_SECRET` (`leaseAuthorized`, constant time), and opens to nobody when
  `TICK_SECRET` is unset or equal to `CRON_SECRET` or `CRON_SECRET_EXT`. It hands the Zenbook tick
  worker a 2-hour Turso group token (`mintGroupToken`, the platform API), the telemetry store's
  token, and the current access token of each asked user the claim's rule leases (active;
  the admin alone under `SIGNUPS=owner`), each checked to belong to the uid it is filed under.
  Refresh tokens, `TOKEN_KEYS`, the platform token and the Spotify client secret never leave
  Vercel. Each lease is written to lazyboy-app's `events` (`lease`, `lease-store`) before
  anything is handed out; when that write fails, nothing is. Rotating `TICK_SECRET` cuts the
  worker off at its next lease. A group token it already holds cannot be revoked alone and
  lapses within 2 hours; an access token, within the hour.
- **`TICK_SECRET` holders:** Vercel production env (`TICK_SECRET`, Sensitive) and the Zenbook's
  `~/lazyboy-tick/secret.env` (mode 600), which the worker deletes from its environment at
  start. Nowhere else: it opens only `/api/cron/lease`.
- **CSRF.** Auth.js protects its routes; Next.js server actions are POST-only with origin checks. The
  POST route handlers (`/api/sync`, `/api/playlists/sync`, `/api/playlists/[id]/tracks`,
  `/api/metrics`) check no origin: they rely on the session cookie's `SameSite=Lax` (Auth.js's default, not overridden in
  `src/lib/auth.ts`), which a cross-site POST does not carry.
- **Baseline security headers** in `next.config.ts` (`X-Content-Type-Options`,
  `X-Frame-Options: DENY`, `Referrer-Policy`, `Permissions-Policy`, HSTS).
- **Secrets are gitignored** (`.env.local`); only `.env.example` is committed.
- **Who may sign in.** The `signIn` callback asks the app database (`identity-read.ts
  resolveSignIn`), keyed on Spotify's `account_id`: the admin's row, or, from Phase 4a with
  `SIGNUPS=invite`, an invite Rem approved, claimed once by the account carrying that request's
  signed cookie (`request-cookie.ts`). `SIGNUPS=owner` refuses every row but the admin's at
  sign-in, at every request's identity read and at the cron's claim, so one variable and a
  redeploy freeze every friend. A refused login gets AccessDenied (or a named case on /login)
  before the token is written. The owner-only guard `src/lib/owner.ts` was removed in Phase 4a.
- **Scripts name their user.** Every script that reads or writes a user's database requires
  `--user <uid>`, checked before it opens anything, and refuses a database that names another
  owner (`scripts/script-user.mjs`). A uid other than `OWNER_UID` opens the database its app
  database `users` row names, and one that is unknown, `provisioning`, `deleting` or `deleted`
  is refused before any user database opens.

## Before production — checklist

- [ ] **`AUTH_URL`** set to the real HTTPS origin; **`AUTH_SECRET`** is a strong random value
      (`openssl rand -base64 32`), stored in the host's secret manager, not in the repo.
- [x] **User-scope the listen-history store.** A database per user, reached only through
      `forUser(uid)` (multi-user Phase 1), at the database the user's `users` row names
      (Phase 2, with the tokens encrypted in `user_tokens`); Phase 4a adds the first other user.
- [ ] **Spotify's Personal tier (development mode until Dec 8, 2026) allows the owner plus five other accounts** (the dashboard's
      User Management; Spotify's access-tiers page; multi-user PLAN §13.2, RULINGS Oct 15 12:46 PM). Each friend is added by hand in the dashboard;
      at most five under Spotify's rule, and the multi-user plan sizes for Rem plus four (PLAN target U). Other accounts get Spotify's 403 at sign-in.
      Extended quota (now the Business tier: any registered business can apply, and it needs KYB verification and Spotify's approval of the integration) is not sought.
- [ ] **Content-Security-Policy.** Add a strict CSP with per-request nonces for Next's inline
      runtime (omitted now because a naive CSP breaks the app).
- [ ] **Rate limiting** on route handlers / server actions (e.g. per-IP or per-user) to protect
      both this app and the Spotify quota.
- [ ] **Input validation** on what callers send: server-action arguments (the history search's
      `query`, `day`, track `uri`/`id`, playlist ids) and route params (playlist and task
      `[id]`) — currently lightly coerced (`day` alone is
      shape-checked); tighten before exposing publicly.
- [ ] **HTTPS enforced** end-to-end (HSTS is set, but confirm the host redirects HTTP→HTTPS).
- [ ] **No token/secret logging.** Keep the temporary `console.log` debugging out of committed
      code. Two deliberate diagnostics remain, neither with a token: db.ts's one-line
      `storePlaylists-diff` (a playlist id and the changed field's values, in Vercel's logs;
      a name or owner id change logs the field name only) and
      the browser-side, opt-in (`/home?perf=1`) `[lb-perf]` line (search-perf.ts). Scrub any
      error reporting of tokens.
- [ ] `allowedDevOrigins` is dev-only and harmless in prod, but review it isn't masking a real
      CORS need.

## Rotating a token key (multi-user PLAN §5.3, decision 23: on compromise only)

1. Put the new key first: `TOKEN_KEYS=v2:<new>,v1:<old>` (generated inside the pipe that sets
   it, one copy kept somewhere safe), and redeploy. The first runtime to hold `v2` writes its
   sentinel; new writes take `v2`, old blobs still read under `v1`.
2. Re-encrypt every blob not under the first key: the daily chore `rekeyTokens`
   (`src/lib/token-rekey.ts`, finding 71736 F5) does it at the next daily run, for every user
   whatever their status, each under that user's refresh lease; its outcome in the daily reply
   reads `by key v2:<n>` once nothing is left under `v1`. A refresh also rewrites an active
   user's blob within the hour, but a friend who is not leased (any status but `active`, or any
   friend while `SIGNUPS=owner` stands) gets no refresh, so only the chore moves theirs. Until
   it has, the hourly health check is red with `token-key`.
3. Drop `v1` only after the health check is green again (or
   `SELECT count(*) FROM user_tokens WHERE blob LIKE 'v1.%'` reads 0). A new key placed last by
   mistake (`v1,v2`) leaves the blobs under `v1`, which the health check reads as green, so
   check that the daily outcome names `v2`. A list that drops a key a blob still uses is refused at
   cold start (`TOKEN_KEYS: key v1 is not listed, and <n> token blob(s) still use it`): the
   deploy answers every request "unavailable" and touches no user, as a wrong key does, until
   `v1` is listed again. Before this check, the cold-start check covered the configured keys
   only, and each blob still under a dropped key failed one user at a time (a `decrypt` event
   each, the user left `active`, nothing written) until that user signed in again.

## Restores (multi-user PLAN §12.5)

Every Turso restore makes a database with a new name (point-in-time and dump restores alike),
and the app follows `users.db_name` on every request, so a new name is safe.

- **A user's database** (Rem's or a friend's): create it from point-in-time or a dump; check its
  `owner_uid`, and destroy a copy that fails the check then and there (`turso db destroy`; the
  deletion job refuses all of a uid's databases while one names someone else); write a new
  `store_epoch`; set the user's `sync_state` to `paused` (Phase 3); move `users.db_name` to the
  new name; delete the old database's `owner_uid`, so any process still holding it refuses it at
  its next open; resume. A warm instance reaches the new name at
  the user's next identity read (or claim): `forUserAt` drops the old name's client and open
  verdict and checks the new database's owner. Rem's database restored from a nightly backup
  holds no plaintext token; his token is in `user_tokens`, which the restore does not touch. A
  friend's new name is `lb-u-<uid>-r<N>` (N from 1 to 999, unused): the deletion job destroys
  `lb-u-<uid>` and every `lb-u-<uid>-r` with one to three digits (`-r0` and `-r007` too), so it
  takes the restored database and the original together when Turso's list names the original: the
  job looks the row's own database and the original `lb-u-<uid>` up by name and finds any other
  `lb-u-<uid>-r<N>` only in the list, and it waits on a list whose entries carry no `Name` or that
  leaves out the row's own database or the original while Turso has it. That includes the next run
  of a deletion stopped after it destroyed the row's own restored copy and before the original: the
  row then names a database Turso no longer has, and the original is still found by name. The job
  destroys any other copy before those two, so a deletion stopped on a copy's DELETE (the first
  restore's copy of a friend restored twice, or the copy of a restore in flight) keeps those two and
  waits the same way. A 200 list that names those two is believed about any other copy,
  which is then left; and once a run that believed one has destroyed those two, a later 200 list
  without the copy, an empty one included, ends the job with it left (multi-user PLAN §12.3 step 2).
- **`lazyboy-app`**: the restored copy revives what changed since it was taken, so before the
  pingers resume: delete every `users` row none of whose databases (`lb-u-<uid>`,
  `lb-u-<uid>-r<N>`) still exists (`turso db list`), re-run their telemetry deletion, re-apply
  every deletion and disable recorded since the copy in the telemetry store's lifecycle log, point
  each remaining friend's `db_name` at the one of their databases whose `owner_uid` is their uid
  (after a restore since the copy, the newest `lb-u-<uid>-r<N>`; the copy's row names the original
  that restore stripped, which the open and the deletion job both refuse); a friend none of whose
  databases carries their uid was being deleted (the job destroyed their `lb-u-<uid>-r<N>`, with any
  copy before it, and stopped before the original, which it destroys last, so the log has no line
  for it): set their row `disabled` with
  `db_name` a `lb-u-<uid>-r<N>` that `turso db list` does not show (the copy the job destroyed),
  which the job passes over, and run `node scripts/user.mjs --remove <uid>`; bump every
  `session_epoch` (sessions ended since the copy stay ended), delete every row of `friend_links`,
  `friend_codes`, `friend_prefs`, `friend_queue` and `friend_reads` (the copy would revive links either side
  ended, and DND choices since changed; everyone links again, docs/FRIENDS.md §7), then resume. Point
  `APP_DATABASE_URL` at the new name and redeploy. Its `user_tokens` blobs need the same
  `TOKEN_KEYS`.
- **Restore `lazyboy-app` from Turso's point-in-time history** (one day on the free plan): it
  holds every user's rows. The nightly copies on the Zenbook and OneDrive hold the admin's rows
  alone (RULINGS Oct 15 6:21 PM; `ops/zenbook-backup/backup.py` `keep_admin_app_rows`), so a
  restore from one brings back no friend: every `lb-u-<uid>` and `lb-u-<uid>-r<N>` in `turso db
  list` is then a database no `users` row names, which no session, tick, Disconnect or daily chore
  reaches, and nothing ever removes. A friend's data is kept only while they stay connected and
  goes within five days of leaving, so after such a restore, the same day: list those databases,
  tell each friend their account was lost, and for each uid insert a stub row naming the one of
  its databases whose `owner_uid` is the uid: `lb-u-<uid>`, or for a friend who had been restored
  the newest `lb-u-<uid>-r<N>` (the original that restore stripped is refused by the job); when
  none carries the uid (a deletion destroyed the restored copy and stopped before the original), a
  `lb-u-<uid>-r<N>` that `turso db list` does not show, which the job passes over. The
  stub is `INSERT INTO users (uid, spotify_id, db_name, status, status_at, is_admin,
  session_epoch, invited_at) VALUES ('<uid>', 'orphan:<uid>', '<that database>', 'disabled', <now
  ms>, 0, 1, 0)` (`disabled`, so no tick or session takes it). Then run `node scripts/user.mjs
  --remove <uid>`, which destroys every database of the uid's, deletes its telemetry and logs it
  (`tests/isolation/t11-deletion.test.ts` runs the three stubs through the job).
  A friend who wants back is invited again, with a new uid and an empty history.
- **Rehearsed** before the first friend: restore a throwaway user's database under
  `lb-u-<uid>-r1`, see the app serve from it, then delete the user and see both databases go;
  set right a row left on the stripped original, by each of the two lines above, and delete it; and
  finish a deletion stopped after it destroyed the restored copy, by the same lines; and see a
  deletion with a restore in flight, stopped on the copy's DELETE, finished by its next run.

## Rollback (multi-user PLAN §13.5)

1. **Revert the phase's merge on `main` and push.** An ordinary production deploy of the old
   code on today's environment; it survives the morning push and keeps domain assignment on.
2. **Instant Rollback only as a stopgap** while the revert builds, and only when the previous
   deployment is the pre-phase build and no secret or store credential changed in between.
   That rules it out across Phase 0 and Phase 1 (`AUTH_SECRET` rotated), Phase 2 (the
   `lazyboy` token invalidated) and Phase 4a (friends' cookies would meet pre-friend code).
   Undo Rollback once the revert is live.
3. **Environment changes are additive**, or the phase says why the older build works with the
   new value. Phase 1's four `meta` keys and `OWNER_UID` are ignored by the build before it.
4. **Schema state**: additive steps leave `min_reader`, so the older build opens the database;
   a rebuild raises it, and that phase's rollback is the migrate script's reverse step.
5. **After each secret rotation**, once the new build has run a day, delete the production
   deployments built before it (`vercel rm <url>`), so no rollback can bring the old secret
   back or put single-user code in front of a friend's cookie.
6. **Rehearse it** on Rem alone inside the phase's soak.

**Phase 2's cell** (PLAN §11.4 "Rollback"). The build before Phase 2 reads Rem's plaintext
token row in `lazyboy.meta`, which Phase 2 keeps for a week after the move:

- **Inside the week**: revert and push. The older build runs on the group token, which reaches
  `lazyboy`, and reads the plaintext row; an access token past its expiry is renewed by the
  unchanged refresh token. If Rem pressed Log out under Phase 2, the plaintext copy went with
  his row, so he signs in once.
- **After the week** (the plaintext row deleted, §11.4 step 6): set `LB_TOKEN_ROLLBACK=1` in
  Production and redeploy Phase 2 first. Rem's next token read in each process writes his
  plaintext row back from his blob (`[token-move] rollback: … written back from the blob`) and
  every later write of his tokens is mirrored there. Check the row exists, then revert.
- Never Instant Rollback across Phase 2: every deployment before it holds the invalidated
  `lazyboy` token. A rollback to a build from before the interim pinger's guard pauses the
  cron-job.org job first.

## Inviting a friend (multi-user Phase 4a; PLAN §12.1 as RULINGS Oct 15 12:46 PM rule it)

Two gates, both needed: Spotify's User Management list (five accounts in development mode, Rem's
included; since Dec 2026 the owner plus five others, lane 71794) and an invite in the app database. Production runs `SIGNUPS=invite`; `owner` freezes
every friend with one redeploy.

1. The friend asks at `/join`: the e-mail on their Spotify account, a name or none, and the
   policy and terms accepted. The form stores one request (`app-db.ts createJoinRequest`, capped
   in SQL: 5 an hour, 8 waiting, none once 5 places are held) and leaves a signed request cookie
   for two days. It creates no database and calls nothing outside the app database.
   Lane 71760 (71724 F1-F4): a cross-site post is refused with 403 before the body is read
   (Sec-Fetch-Site, else Origin against the host); one client network holds at most one waiting
   request (`requests.client_key`, an HMAC of the first X-Forwarded-For entry's IPv4 address or
   IPv6 /64 under a key from AUTH_SECRET, dropped at `--approve`); an address that already has an
   open request is answered as a new one, with a decoy cookie that names no request, which `/join`
   shows as a request that is in; under `SIGNUPS=owner` `/join` shows the closed notice to a
   request cookie's holder too and reads nothing for it.
2. Rem, in his own terminal (it prints e-mails, so it refuses inside a Claude Code session):
   `node scripts/invite.mjs --list`.
3. Rem adds the e-mail in the Spotify dashboard's User Management.
4. `node scripts/invite.mjs --approve <request id>`: reserves the uid, creates `lb-u-<uid>`
   with the Keychain's platform token, applies the user schema and its four `meta` keys, marks
   the row `invited` and prints the join link (14 days). `--decline <request id>` drops a
   request; `--revoke <uid>` withdraws an unclaimed invite and destroys its databases (a restore's too). It
   moves the row from `invited` back to `provisioning` before the destroy, so a sign-in landing
   during the withdrawal claims nothing, and one that landed first keeps the account and the
   withdrawal refuses (lane 71712 finding 6; lane 71760, 71724 F5). A failed destroy puts the row
   back as it was, and the next withdrawal holds it again.
   [Lane 71770: each command also takes `--env <file>`, the file `vercel env pull
   --environment=production <file>` writes; its `TURSO_PLATFORM_TOKEN` replaces the Keychain's
   when it has a value. The script refuses a file inside the repo (R8 in
   docs/multi-user/review-security.md), and a pull of any other environment. The pulled file holds
   every production variable Vercel lets the CLI read, so delete it after use. `--dry-run` prints
   what `--approve`, `--revoke` or `--decline` would change and writes nothing.]
5. The friend connects, from the browser that filled in the form or through the link; their
   sign-in claims the invite once, by compare-and-set (`claimInvite`; T9,
   `tests/isolation/claim-signin.test.ts`). An unclaimed invite expires on its 14th day.

[Lane 71775, Dec 19, 2026, on branch `fix/71775-approver-port`, not deployed: Spotify's User
Management page allows five users besides the app's owner, so `SEATS` is 6 (Rem and five friends)
where the lines above say five accounts with Rem's included. The Zenbook's approver can run steps
2 to 4 instead of Rem's terminal: it e-mails Rem each pending request, and on his "ok" moves the
request `rem_ok`, adds the address in User Management (`ops/zenbook-approver/spotify-allowlist.mjs`,
headless, on a saved login), moves it `allowlisted`, then `approve`, which provisions as `--approve`
does but mints no join link, since the friend's own browser holds the request cookie. A "no" moves it
`rejected` (deleted with the pending ones after 14 days); a login, captcha, verification or full
list moves it `allowlist_blocked` for Rem. Spotify's 403 at the first sign-in of an approved request
then means the account uses another address: /join says so and offers the form again.]

[Lane 72094, Dec 21, 2026, branch `fix/72094-one-button`, not deployed (Rem, Dec 21, 12:32 AM): one
Connect Spotify button on /login, no "Ask to join" link. Spotify's 403 lands on `/?from=spotify`
under `SIGNUPS=invite` (`/login?error=SpotifyNotRegistered` under `owner`, as before), so `/` holds
step 1 and the request's state instead of `/join`, which now redirects to `/` and reads nothing.
`/` (`src/app/page.tsx`, `src/lib/pending-request.ts`) redirects to /home as before unless the
browser holds a valid request cookie or carries `?from=spotify` or a form refusal's `?error=`; then,
after `requireUser` (a live session goes to /home), it reads only the request its own signed cookie
names and shows the form (a name and the account's e-mail, posted to the same `POST /api/join` with
its limits; no terms box, since the person pressed Connect Spotify under /login's consent line, so
the form posts `agree=on`), the waiting lines, the approved screen (the sign-in starts by itself),
or the declined line. A decoy cookie shows as a waiting request; a failed read shows as waiting,
never as declined; under `owner` no cookie counts and nothing is read. While a browser holds a
valid request cookie (`invite` only), `requirePageUser` sends it to `/` instead of `/login`; no
session or uid exists for it until the claim in step 5. An approved request whose sign-in Spotify
refuses shows the e-mail line with Connect Spotify and the form, and does not start the sign-in
again.]

## Deleting a friend's data (PLAN §12.3; decision 21 as ruled: never Rem's)

- **Their choice**: `/disconnect` (the export first, the typed word; Rem removed the sign-in
  within ten minutes it also asked for on Dec 24, 2026). The job runs at once; its last step
  waits out the 50-s lease window and finishes in `after()` or at the next daily run.
- **Rem's**: `node scripts/user.mjs --remove <uid>` with `TELEMETRY_DATABASE_URL` and
  `TELEMETRY_AUTH_TOKEN` in the shell (after a friend asks by e-mail, or after the health check
  reports them `removed` from the allowlist for a week). `--disable` / `--enable` end and restore
  their sessions and sync without deleting. `--hold <uid>` keeps a friend off the day-4 list
  (app_meta `deletion_hold:<uid>`, their status and sign-in untouched) until `--unhold <uid>`
  (lane 71749).
- **Automatic**: day 4 of a confirmed revocation, held while an app-wide `invalid_grant` event
  stands, run by the daily chores (`/api/cron/daily`, and the tick when they are overdue), which
  also retry any deletion still `deleting`. Also held while `SIGNUPS=owner` stands (the freeze
  refuses the friend's sign-in, the one way to stop the clock) and while Rem holds the uid. No
  refresh precedes the deletion: lane 71749's refresh right before each day-4 deletion and the
  tick's confirming refresh 10 minutes after the failure were removed (lane 71808, Rem, Dec 19,
  2:58 AM), since Spotify's docs say not to retry a refresh after `invalid_grant`. The failure
  itself decides `revoked` or not and discards the stored tokens (`clearTokensIfStale`).
  A sign-in carrying an approved invite for the same Spotify account claims over the `deleted`
  row, which then keeps no account_id; without one it is still told the account was deleted and
  when (lane 71749).
- **What it removes**: the sessions (epoch + 1), the token, queue, lock and request rows, every
  database of the uid's, `lb-u-<uid>` and a restore's `lb-u-<uid>-r<N>` (the row's own and
  `lb-u-<uid>` looked up by name, any other found in Turso's list; Turso's Platform API,
  `TURSO_PLATFORM_TOKEN`, Production only), their rows in every telemetry
  table with a `user_id` column (api_log, client_metrics, the meter's cpu_meter), then the users
  row becomes `deleted` (uid, account_id, status, date) for at most five days. While that row is
  kept, every daily run deletes the uid's telemetry rows again (a request or task in flight writes
  after the job) and expires the uid's entries in Vercel's Data Cache (the `u:<uid>` tag userCache
  puts on each). It refuses the admin, any row not naming one of the uid's databases, the row's
  own database unless its `owner_uid` is the uid, and any database of the uid's whose `owner_uid`
  is someone else's (T11). A refusal of the name or the owner records a `deletion-refused` event
  for the uid, which the health check reports as `event`: the deletion asked for has not run
  (lane 71730, 71712-5). Backups hold no friend's data to delete (`ops/zenbook-backup`: the
  nightly job deletes any `lb-u-` copy first and checks that none is left). The browser that
  disconnects clears its copies before the action runs.
- **When it cannot read** Turso's list or a database's owner (an owner missing, NULL or with no
  `meta` table reads as none; only a 404 is no database; any other failed look up or read is not an
  answer, and neither is a list whose entries carry no `Name` or that leaves out the row's own
  database or the original `lb-u-<uid>` while Turso has it, which the job destroys after any other
  copy, so a deletion stopped on any DELETE still has one of them to check the list against; a 200
  list naming those two is an answer about any other copy, as the Restores section says), it
  changes nothing and records a `deletion-stalled` event, which
  `/api/cron/health` reports once (`event`), since the daily runs retry only a `deleting` row and a `revoked` one
  from its day 4; a row already `deleting` records none and waits for them. Disconnect tells the person nothing was
  changed and to try again; `user.mjs` says the same. Once Turso answers, Rem runs `node
  scripts/user.mjs --remove <uid>` for the uid in `SELECT uid FROM events WHERE code =
  'deletion-stalled'` whose row has not reached `deleted`. A friend's sign-in from `revoked` deletes
  their events, reported or not (`clearDeletionStalled`): signing in again cancels the day-4 deletion.
- **Check it finished**: `/api/cron/health` turns red (`deletion`) on a user `revoked` or
  `deleting` for over a day; the users row reads `deleted`; `turso db list` has no `lb-u-<uid>`
  and no `lb-u-<uid>-r<N>`.

## A suspected cross-user exposure (multi-user PLAN §13.6)

For an isolation event that is not a test, a friend's report, or anything else that suggests
one person saw or changed another's data:

1. **Freeze**: set `SIGNUPS=owner` and redeploy; every non-admin session ends at its next
   request and every non-admin sync at the next claim.
2. **Keep the evidence**: the isolation events and their codes (`client_metrics` rows with
   event `isolation` in Phase 1, `events` from Phase 2), `api_log` by `user_id` for the
   window, the deployment id, the request ids in Vercel's logs while they last (about an hour
   on Hobby).
3. **Work out whose data reached whom**, from the codes and the logs.
4. **Within 24 hours of suspecting it**, write to `security@spotify.com` (Developer Terms, Data
   Protection Appendix §9) and tell the affected friend directly.
5. **Fix**, move the affected shape tokens so every cached body is rebuilt, and run the whole
   suite with its planted-bug self-test.
6. **Unfreeze**, and add the case to the isolation suite.

---

**Related:** [ARCHITECTURE → Auth & tokens](ARCHITECTURE.md#auth--tokens) (how refresh is
coordinated) · [GOTCHAS → Per-instance server state / Production security](GOTCHAS.md) ·
[ROADMAP](ROADMAP.md) · [multi-user PLAN](multi-user/PLAN.md) and [Phase 1](multi-user/PHASE1.md).
