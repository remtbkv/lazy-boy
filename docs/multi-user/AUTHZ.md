# Who may call what: the authorization map

Generated from `tests/isolation/authz-registry.ts` and the code by `tests/isolation/authz-doc.ts`; do not edit by hand. `npm test` fails when this file is stale; `AUTHZ_WRITE=1 npx vitest run tests/isolation/authz-map.test.ts` rewrites it. Every cell below is a test (`tests/isolation/authz-{route,auth,action,page}.test.ts`) that runs the entry point through the real Auth.js (a real cookie, src/lib/auth.ts's own callbacks) against a throwaway store seeded with Rem's rows and the scripted Spotify.

67 entry points × 12 principals = 804 cells: 293 allow, 431 deny, 80 isolated. 2 cells are not at their target in today's single-user code; each is pinned to what it does today and names the phase that moves it. 11 findings (cells with no explicit rule), 22 red-team checks (2 pinned).

`AUTHZ_TARGET=1 npx vitest run tests/isolation/authz-` runs every pinned cell and check against its target instead: what fails is what the phases still owe.

## 1. Principals, verdicts, phases

- `anon`: no session
- `rem`: Rem (owner)
- `friendA`: friend A
- `friendB`: friend B
- `revoked`: friend whose access was revoked
- `vercelCron`: Vercel cron (CRON_SECRET, no x-vercel-cron header)
- `zenbookPinger`: Zenbook pinger (CRON_SECRET)
- `zenbookRecorder`: Zenbook recorder (its own Spotify token, no app secret)
- `cronjobOrg`: cron-job.org (CRON_SECRET_EXT)
- `staleSecret`: cookie signed before the AUTH_SECRET rotation
- `staleLogout`: Rem's cookie replayed after Log out
- `forged`: cookie forged without AUTH_SECRET

Verdicts: **A** allow (Rem's own entry points: it must reach Rem's data, rows or Spotify grant; public ones: not refused). **D** deny (refused, and nothing of Rem's read into the answer, written, or called on Spotify). **I** isolated (a friend: never Rem's data, rows or grant; refused until Phase 4a, their own data after). `D ←A P1` = target D, today A (it reaches Rem's data), Phase 1 moves it; `a` = today it answers without touching anything of Rem's.

Phases: P1 Phase 1's turn (lane 12: requireUser and the uid's identity check, forUser, userCache, uid in ETags and bodies, /usage admin-only, /api/metrics' uid, auth_time); P2 Phase 2's turn (lane 15: the identity read's status and session_epoch, per-user tokens); P3 Phase 3's turn (lane 17: the per-user tick, daily chores on daily_at); P4a Phase 4a's turn (lane 19: Log out bumps session_epoch, the invite claim, the bounds); L07 the interim pinger (lane 07: CRON_SECRET_EXT).

## 2. The matrix

| entry point | anon | rem | friendA | friendB | revoked | vercelCron | zenbookPinger | zenbookRecorder | cronjobOrg | staleSecret | staleLogout | forged |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| GET /api/build | A | A | A | A | A | A | A | A | A | A | A | A |
| GET /api/now-playing | D | A | I | I | D | D | D | D | D | D | D | D |
| POST /api/sync | D | A | I | I | D | D | D | D | D | D | D | D |
| POST /api/metrics | D | A | I | I | D | D | D | D | D | D | D | D |
| GET /api/search/library | D | A | I | I | D | D | D | D | D | D | D | D |
| GET /api/search/history | D | A | I | I | D | D | D | D | D | D | D | D |
| GET /api/search/h/[segment] | D | A | I | I | D | D | D | D | D | D | D | D |
| GET /api/tasks/[id] | D | A | I | I | D | D | D | D | D | D | D | D |
| POST /api/playlists/[id]/tracks | D | A | I | I | D | D | D | D | D | D | D | D |
| POST /api/playlists/sync | D | A | I | I | D | D | D | D | D | D | D | D |
| GET /api/cron/sync | D | D | D | D | D | A | A | D | A | D | D | D |
| GET /api/cron/usage-check | D | D | D | D | D | A | A | D | D | D | D | D |
| GET /api/cron/daily | D | D | D | D | D | A | A | D | D | D | D | D |
| GET /api/cron/store-bench | D | D | D | D | D | A | A | D | D | D | D | D |
| GET /api/cron/health | D | D | D | D | D | A | A | D | A | D | D | D |
| GET /api/auth/session | D | A | I | I | D | D | D | D | D | D | D ←a P4a | D |
| POST /api/auth/session | D | A | I | I | D | D | D | D | D | D | D ←a P4a | D |
| GET /api/auth/csrf | A | A | A | A | A | A | A | A | A | A | A | A |
| GET /api/auth/providers | A | A | A | A | A | A | A | A | A | A | A | A |
| GET /api/auth/signin | A | A | A | A | A | A | A | A | A | A | A | A |
| GET /api/auth/signout | A | A | A | A | A | A | A | A | A | A | A | A |
| GET /api/auth/error | A | A | A | A | A | A | A | A | A | A | A | A |
| GET /api/auth/verify-request | A | A | A | A | A | A | A | A | A | A | A | A |
| GET /api/auth/webauthn-options | A | A | A | A | A | A | A | A | A | A | A | A |
| POST /api/auth/signin/spotify | A | A | A | A | A | A | A | A | A | A | A | A |
| GET /api/auth/callback/spotify | D | A | I | I | D | D | D | D | D | D | D | D |
| POST /api/auth/callback/spotify | D | A | I | I | D | D | D | D | D | D | D | D |
| POST /api/auth/signout | A | A | A | A | A | A | A | A | A | A | A | A |
| action login | A | A | A | A | A | A | A | A | A | A | A | A |
| action logout | D | A | I | I | D | D | D | D | D | D | D | D |
| action mergeAction | D | A | I | I | D | D | D | D | D | D | D | D |
| action saveQueueAction | D | A | I | I | D | D | D | D | D | D | D | D |
| action subtractPreviewAction | D | A | I | I | D | D | D | D | D | D | D | D |
| action saveCompareDiffAction | D | A | I | I | D | D | D | D | D | D | D | D |
| action addToQueueAction | D | A | I | I | D | D | D | D | D | D | D | D |
| action playTrackAction | D | A | I | I | D | D | D | D | D | D | D | D |
| action playFromPlaylistAction | D | A | I | I | D | D | D | D | D | D | D | D |
| action playPlaylistAction | D | A | I | I | D | D | D | D | D | D | D | D |
| action saveToLikedAction | D | A | I | I | D | D | D | D | D | D | D | D |
| action removeFromPlaylistAction | D | A | I | I | D | D | D | D | D | D | D | D |
| action playerSetPlayingAction | D | A | I | I | D | D | D | D | D | D | D | D |
| action playPlaylistTrackAction | D | A | I | I | D | D | D | D | D | D | D | D |
| action resumePlaylistAction | D | A | I | I | D | D | D | D | D | D | D | D |
| action startCleanAction | D | A | I | I | D | D | D | D | D | D | D | D |
| action deletePlaylistAction | D | A | I | I | D | D | D | D | D | D | D | D |
| action trackMenuAction | D | A | I | I | D | D | D | D | D | D | D | D |
| action dockDataAction | D | A | I | I | D | D | D | D | D | D | D | D |
| action dayTracksAction | D | A | I | I | D | D | D | D | D | D | D | D |
| action dailyStatsAction | D | A | I | I | D | D | D | D | D | D | D | D |
| action allTimePlaysAction | D | A | I | I | D | D | D | D | D | D | D | D |
| action searchPlaysAction | D | A | I | I | D | D | D | D | D | D | D | D |
| action refreshHistoryAction | D | A | I | I | D | D | D | D | D | D | D | D |
| page /home | D | A | I | I | D | D | D | D | D | D | D | D |
| page /playlists | D | A | I | I | D | D | D | D | D | D | D | D |
| page /playlists/[id] | D | A | I | I | D | D | D | D | D | D | D | D |
| page /usage | D | A | D | D | D | D | D | D | D | D | D | D |
| page /friends | A | A | A | A | A | A | A | A | A | A | A | A |
| layout (app) | D | A | I | I | D | D | D | D | D | D | D | D |
| page / | A | A | A | A | A | A | A | A | A | A | A | A |
| page /login | A | A | A | A | A | A | A | A | A | A | A | A |
| page /reconnect | A | A | A | A | A | A | A | A | A | A | A | A |
| page /signed-out | A | A | A | A | A | A | A | A | A | A | A | A |
| page /privacy | A | A | A | A | A | A | A | A | A | A | A | A |
| page /terms | A | A | A | A | A | A | A | A | A | A | A | A |
| layout (legal) | A | A | A | A | A | A | A | A | A | A | A | A |
| layout (root) | A | A | A | A | A | A | A | A | A | A | A | A |
| page /kbtest | D | D | D | D | D | D | D | D | D | D | D | D |

## 3. Each entry point

### GET /api/build

- File: `src/app/api/build/route.ts`. Gate today: none (public).
- Does, when allowed: returns this deployment's build id; no store, no session.
- Calls (from the source): via `meterRequest`, `meterStart`.
- `anon`, `rem`, `friendA`, `friendB`, `revoked`, `vercelCron`, `zenbookPinger`, `zenbookRecorder`, `cronjobOrg`, `staleSecret`, `staleLogout`, `forged`: A — public by design: a git sha already public in every asset URL (route comment, GOTCHAS)

### GET /api/now-playing

- File: `src/app/api/now-playing/route.ts`. Gate today: `src/app/api/now-playing/route.ts:33`.
- Does, when allowed: reads Spotify's player state (/me/player) with Rem's grant; reads and writes the context-name cache (contexts).
- Calls (from the source): store `forUser`; Spotify `currentlyPlaying`, `contextName`; via `spotifyAccessTokenFor`, `requireUser`, `spotifyClient`, `spotifyCooldownMs`, `currentMode`, `meteredBody`.
- `anon`: D — requireUser refused → 200 {playing:null} with no store read (deliberately not 401: polled every 6 s)
- `rem`: A — the owner's session: the identity check allows OWNER_UID, Phase 1's one user (src/lib/identity.ts)
- `friendA`, `friendB`: I — requireUser: Phase 1's identity check knows one uid, OWNER_UID, so this cookie's uid is refused (the jwt callback signs it out) before any read
- `revoked`: D — requireUser: Phase 1's identity check knows one uid, OWNER_UID, so this cookie's uid is refused (the jwt callback signs it out) before any read
- `vercelCron`, `zenbookPinger`, `zenbookRecorder`, `cronjobOrg`: D — carries no session cookie; user entry points read only the cookie, so auth() is null and the Authorization header is never consulted
- `staleSecret`, `forged`: D — the JWE does not decrypt under the current AUTH_SECRET, so Auth.js answers no session (auth() null)
- `staleLogout`: D — the token row is gone, so the jwt callback sets session.error and requireUser refuses it, the pages' rule (PLAN §5.4)

### POST /api/sync

- File: `src/app/api/sync/route.ts`. Gate today: `src/app/api/sync/route.ts:20`.
- Does, when allowed: harvests recently-played with Rem's grant into plays/tracks; writes meta user_tz_offset from the tzoffset cookie (only when it changes) and the sync stamps.
- Calls (from the source): store `forUser`; via `afterResponse`, `spotifyAccessTokenFor`, `requireRouteUser`, `spotifyClient`, `syncRecentPlays`, `currentMode`.
- `anon`: D — requireRouteUser: no session → 401 with the signed-out marker before any read
- `rem`: A — the owner's session: the identity check allows OWNER_UID, Phase 1's one user (src/lib/identity.ts)
- `friendA`, `friendB`: I — requireUser: Phase 1's identity check knows one uid, OWNER_UID, so this cookie's uid is refused (the jwt callback signs it out) before any read
- `revoked`: D — requireUser: Phase 1's identity check knows one uid, OWNER_UID, so this cookie's uid is refused (the jwt callback signs it out) before any read
- `vercelCron`, `zenbookPinger`, `zenbookRecorder`, `cronjobOrg`: D — carries no session cookie; user entry points read only the cookie, so auth() is null and the Authorization header is never consulted
- `staleSecret`, `forged`: D — the JWE does not decrypt under the current AUTH_SECRET, so Auth.js answers no session (auth() null)
- `staleLogout`: D — the token row is gone, so the jwt callback sets session.error and requireUser refuses it, the pages' rule (PLAN §5.4)

### POST /api/metrics

- File: `src/app/api/metrics/route.ts`. Gate today: `src/app/api/metrics/route.ts:25`.
- Does, when allowed: appends client timing rows to client_metrics under the session's uid (shown on /usage); drops server-only event names.
- Calls (from the source): store `recordClientMetrics (w)`; via `requireRouteUser`.
- `anon`: D — requireRouteUser: no session → 401 with the signed-out marker before any read
- `rem`: A — the owner's session: the identity check allows OWNER_UID, Phase 1's one user (src/lib/identity.ts)
- `friendA`, `friendB`: I — requireUser: Phase 1's identity check knows one uid, OWNER_UID, so this cookie's uid is refused (the jwt callback signs it out) before any read
- `revoked`: D — requireUser: Phase 1's identity check knows one uid, OWNER_UID, so this cookie's uid is refused (the jwt callback signs it out) before any read
- `vercelCron`, `zenbookPinger`, `zenbookRecorder`, `cronjobOrg`: D — carries no session cookie; user entry points read only the cookie, so auth() is null and the Authorization header is never consulted
- `staleSecret`, `forged`: D — the JWE does not decrypt under the current AUTH_SECRET, so Auth.js answers no session (auth() null)
- `staleLogout`: D — the token row is gone, so the jwt callback sets session.error and requireUser refuses it, the pages' rule (PLAN §5.4)

### GET /api/search/library

- File: `src/app/api/search/library/route.ts`. Gate today: `src/app/api/search/library/route.ts:25`.
- Does, when allowed: returns every track in a playlist or Liked Songs (the library index), ETag'd with the uid, private, no-store.
- Calls (from the source): store `forUser`; via `requireRouteUser`, `meteredBody`.
- `anon`: D — requireRouteUser: no session → 401 with the signed-out marker before any read
- `rem`: A — the owner's session: the identity check allows OWNER_UID, Phase 1's one user (src/lib/identity.ts)
- `friendA`, `friendB`: I — requireUser: Phase 1's identity check knows one uid, OWNER_UID, so this cookie's uid is refused (the jwt callback signs it out) before any read
- `revoked`: D — requireUser: Phase 1's identity check knows one uid, OWNER_UID, so this cookie's uid is refused (the jwt callback signs it out) before any read
- `vercelCron`, `zenbookPinger`, `zenbookRecorder`, `cronjobOrg`: D — carries no session cookie; user entry points read only the cookie, so auth() is null and the Authorization header is never consulted
- `staleSecret`, `forged`: D — the JWE does not decrypt under the current AUTH_SECRET, so Auth.js answers no session (auth() null)
- `staleLogout`: D — the token row is gone, so the jwt callback sets session.error and requireUser refuses it, the pages' rule (PLAN §5.4)

### GET /api/search/history

- File: `src/app/api/search/history/route.ts`. Gate today: `src/app/api/search/history/route.ts:16`.
- Does, when allowed: returns every played track and every play (the history index), ETag'd with the uid, private, no-store.
- Calls (from the source): store `forUser`; via `requireRouteUser`, `meteredBody`.
- `anon`: D — requireRouteUser: no session → 401 with the signed-out marker before any read
- `rem`: A — the owner's session: the identity check allows OWNER_UID, Phase 1's one user (src/lib/identity.ts)
- `friendA`, `friendB`: I — requireUser: Phase 1's identity check knows one uid, OWNER_UID, so this cookie's uid is refused (the jwt callback signs it out) before any read
- `revoked`: D — requireUser: Phase 1's identity check knows one uid, OWNER_UID, so this cookie's uid is refused (the jwt callback signs it out) before any read
- `vercelCron`, `zenbookPinger`, `zenbookRecorder`, `cronjobOrg`: D — carries no session cookie; user entry points read only the cookie, so auth() is null and the Authorization header is never consulted
- `staleSecret`, `forged`: D — the JWE does not decrypt under the current AUTH_SECRET, so Auth.js answers no session (auth() null)
- `staleLogout`: D — the token row is gone, so the jwt callback sets session.error and requireUser refuses it, the pages' rule (PLAN §5.4)

### GET /api/search/h/[segment]

- File: `src/app/api/search/h/[segment]/route.ts`. Gate today: `src/app/api/search/h/[segment]/route.ts:36`.
- Does, when allowed: returns one history segment (a UTC month's plays, or the catalog's) at the version the manifest names, private, no-store, the uid only in the body.
- Calls (from the source): store `forUser`; via `requireRouteUser`, `meteredBody`, `isSegmentKey`.
- `anon`: D — requireRouteUser: no session → 401 with the signed-out marker before any read
- `rem`: A — the owner's session: the identity check allows OWNER_UID, Phase 1's one user (src/lib/identity.ts)
- `friendA`, `friendB`: I — requireUser: Phase 1's identity check knows one uid, OWNER_UID, so this cookie's uid is refused (the jwt callback signs it out) before any read
- `revoked`: D — requireUser: Phase 1's identity check knows one uid, OWNER_UID, so this cookie's uid is refused (the jwt callback signs it out) before any read
- `vercelCron`, `zenbookPinger`, `zenbookRecorder`, `cronjobOrg`: D — carries no session cookie; user entry points read only the cookie, so auth() is null and the Authorization header is never consulted
- `staleSecret`, `forged`: D — the JWE does not decrypt under the current AUTH_SECRET, so Auth.js answers no session (auth() null)
- `staleLogout`: D — the token row is gone, so the jwt callback sets session.error and requireUser refuses it, the pages' rule (PLAN §5.4)

### GET /api/tasks/[id]

- File: `src/app/api/tasks/[id]/route.ts`. Gate today: `src/app/api/tasks/[id]/route.ts:9`.
- Does, when allowed: returns one background task's progress and result from the in-process registry, to its owner only (getTaskFor).
- Calls (from the source): via `requireRouteUser`, `getTaskFor`.
- `anon`: D — requireRouteUser: no session → 401 with the signed-out marker before any read
- `rem`: A — the owner's session: the identity check allows OWNER_UID, Phase 1's one user (src/lib/identity.ts)
- `friendA`, `friendB`: I — requireUser: Phase 1's identity check knows one uid, OWNER_UID, so this cookie's uid is refused (the jwt callback signs it out) before any read
- `revoked`: D — requireUser: Phase 1's identity check knows one uid, OWNER_UID, so this cookie's uid is refused (the jwt callback signs it out) before any read
- `vercelCron`, `zenbookPinger`, `zenbookRecorder`, `cronjobOrg`: D — carries no session cookie; user entry points read only the cookie, so auth() is null and the Authorization header is never consulted
- `staleSecret`, `forged`: D — the JWE does not decrypt under the current AUTH_SECRET, so Auth.js answers no session (auth() null)
- `staleLogout`: D — the token row is gone, so the jwt callback sets session.error and requireUser refuses it, the pages' rule (PLAN §5.4)

### POST /api/playlists/[id]/tracks

- File: `src/app/api/playlists/[id]/tracks/route.ts`. Gate today: `src/app/api/playlists/[id]/tracks/route.ts:12`.
- Does, when allowed: reads one playlist's snapshot from Spotify with Rem's grant; re-fetches and rewrites its cached tracks when changed, or when the client sends no snapshot or Spotify reports none.
- Calls (from the source): store `forUser`; Spotify `playlist`, `playlistTracks`; via `spotifyAccessTokenFor`, `requireRouteUser`, `spotifyClient`.
- `anon`: D — requireRouteUser: no session → 401 with the signed-out marker before any read
- `rem`: A — the owner's session: the identity check allows OWNER_UID, Phase 1's one user (src/lib/identity.ts)
- `friendA`, `friendB`: I — requireUser: Phase 1's identity check knows one uid, OWNER_UID, so this cookie's uid is refused (the jwt callback signs it out) before any read
- `revoked`: D — requireUser: Phase 1's identity check knows one uid, OWNER_UID, so this cookie's uid is refused (the jwt callback signs it out) before any read
- `vercelCron`, `zenbookPinger`, `zenbookRecorder`, `cronjobOrg`: D — carries no session cookie; user entry points read only the cookie, so auth() is null and the Authorization header is never consulted
- `staleSecret`, `forged`: D — the JWE does not decrypt under the current AUTH_SECRET, so Auth.js answers no session (auth() null)
- `staleLogout`: D — the token row is gone, so the jwt callback sets session.error and requireUser refuses it, the pages' rule (PLAN §5.4)

### POST /api/playlists/sync

- File: `src/app/api/playlists/sync/route.ts`. Gate today: `src/app/api/playlists/sync/route.ts:10`.
- Does, when allowed: starts a full library scan with Rem's grant as a background task, unless a Spotify cooldown is live, the store synced within 2 h, or the budget is in freeze with a store synced before (each answered as skipped); rewrites playlists, playlist_tracks, saved_tracks.
- Calls (from the source): via `startLibrarySync`, `requireRouteUser`, `taskDone`.
- `anon`: D — requireRouteUser: no session → 401 with the signed-out marker before any read
- `rem`: A — the owner's session: the identity check allows OWNER_UID, Phase 1's one user (src/lib/identity.ts)
- `friendA`, `friendB`: I — requireUser: Phase 1's identity check knows one uid, OWNER_UID, so this cookie's uid is refused (the jwt callback signs it out) before any read
- `revoked`: D — requireUser: Phase 1's identity check knows one uid, OWNER_UID, so this cookie's uid is refused (the jwt callback signs it out) before any read
- `vercelCron`, `zenbookPinger`, `zenbookRecorder`, `cronjobOrg`: D — carries no session cookie; user entry points read only the cookie, so auth() is null and the Authorization header is never consulted
- `staleSecret`, `forged`: D — the JWE does not decrypt under the current AUTH_SECRET, so Auth.js answers no session (auth() null)
- `staleLogout`: D — the token row is gone, so the jwt callback sets session.error and requireUser refuses it, the pages' rule (PLAN §5.4)

### GET /api/cron/sync

- File: `src/app/api/cron/sync/route.ts`. Gate today: `src/app/api/cron/sync/route.ts:55`.
- Does, when allowed: the tick, at most one per 90 s whoever calls (the stamp, acquireLock('tick')): currently-playing and recently-played with Rem's stored grant, harvest stamps, plays; a library rescan every 30 min.
- Calls (from the source): store `forUser`; Spotify `currentlyPlaying`; via `afterResponse`, `getValidAccessTokenFor`, `cronCaller`, `phase1Owner`, `spotifyClient`, `syncRecentPlays`, `syncLibrary`, `shouldHarvest`, `currentMode`.
- `anon`: D — cronCaller() (src/lib/cron-auth.ts) reads only `Authorization: Bearer $CRON_SECRET` (the Zenbook) or `Bearer $CRON_SECRET_EXT` (cron-job.org), timing-safe, an unset secret matching nobody; a cookie is not a secret; no header → 401
- `rem`: D — cronCaller() (src/lib/cron-auth.ts) reads only `Authorization: Bearer $CRON_SECRET` (the Zenbook) or `Bearer $CRON_SECRET_EXT` (cron-job.org), timing-safe, an unset secret matching nobody; a cookie is not a secret; Rem's cookie → 401
- `friendA`, `friendB`, `revoked`, `staleSecret`, `staleLogout`, `forged`: D — cronCaller() (src/lib/cron-auth.ts) reads only `Authorization: Bearer $CRON_SECRET` (the Zenbook) or `Bearer $CRON_SECRET_EXT` (cron-job.org), timing-safe, an unset secret matching nobody; a cookie is not a secret; a cookie → 401
- `vercelCron`: A — Bearer $CRON_SECRET → the tick (vercel.json, 07:00 UTC)
- `zenbookPinger`: A — Bearer $CRON_SECRET
- `zenbookRecorder`: D — cronCaller() (src/lib/cron-auth.ts) reads only `Authorization: Bearer $CRON_SECRET` (the Zenbook) or `Bearer $CRON_SECRET_EXT` (cron-job.org), timing-safe, an unset secret matching nobody; a cookie is not a secret; a Spotify bearer is not the secret → 401
- `cronjobOrg`: A — Bearer $CRON_SECRET_EXT → the tick; the reply is a bare {"ok":true}, never the outcome or the owner alarm (PLAN §7.2 step 0) [F10]

### GET /api/cron/usage-check

- File: `src/app/api/cron/usage-check/route.ts`. Gate today: `src/app/api/cron/usage-check/route.ts:9`.
- Does, when allowed: runUsageCheck: Turso's org usage with TURSO_PLATFORM_TOKEN and yesterday's reconciliation into the read-cost ledger (no per-user data).
- Calls (from the source): via `cronAuthorized`, `runUsageCheck`.
- `anon`: D — cronAuthorized() (src/lib/cron-auth.ts) reads only `Authorization: Bearer $CRON_SECRET`, timing-safe, an unset secret matching nobody; a cookie is not a secret; no header → 401
- `rem`: D — cronAuthorized() (src/lib/cron-auth.ts) reads only `Authorization: Bearer $CRON_SECRET`, timing-safe, an unset secret matching nobody; a cookie is not a secret; Rem's cookie → 401
- `friendA`, `friendB`, `revoked`, `staleSecret`, `staleLogout`, `forged`: D — cronAuthorized() (src/lib/cron-auth.ts) reads only `Authorization: Bearer $CRON_SECRET`, timing-safe, an unset secret matching nobody; a cookie is not a secret; a cookie → 401
- `vercelCron`, `zenbookPinger`: A — Bearer $CRON_SECRET
- `zenbookRecorder`: D — cronAuthorized() (src/lib/cron-auth.ts) reads only `Authorization: Bearer $CRON_SECRET`, timing-safe, an unset secret matching nobody; a cookie is not a secret; a Spotify bearer is not the secret → 401
- `cronjobOrg`: D — CRON_SECRET_EXT is unknown to cronAuthorized() → 401; PLAN §5.5 keeps it out of every cron route but sync and health [F7]

### GET /api/cron/daily

- File: `src/app/api/cron/daily/route.ts`. Gate today: `src/app/api/cron/daily/route.ts:61`.
- Does, when allowed: the daily chores: recompute all-time totals, rebuild the Home payload, prune api_log and client_metrics, the played_at check, the usage check (with the quota_pace mark), the budget record and mode; then the daily_at stamp.
- Calls (from the source): store `forUser`; via `cronAuthorized`, `phase1Owner`, `runUsageCheck`, `runBudgetChore`.
- `anon`: D — cronAuthorized() (src/lib/cron-auth.ts) reads only `Authorization: Bearer $CRON_SECRET`, timing-safe, an unset secret matching nobody; a cookie is not a secret; no header → 401
- `rem`: D — cronAuthorized() (src/lib/cron-auth.ts) reads only `Authorization: Bearer $CRON_SECRET`, timing-safe, an unset secret matching nobody; a cookie is not a secret; Rem's cookie → 401
- `friendA`, `friendB`, `revoked`, `staleSecret`, `staleLogout`, `forged`: D — cronAuthorized() (src/lib/cron-auth.ts) reads only `Authorization: Bearer $CRON_SECRET`, timing-safe, an unset secret matching nobody; a cookie is not a secret; a cookie → 401
- `vercelCron`: A — Bearer $CRON_SECRET → the chores (vercel.json, 09:00 UTC)
- `zenbookPinger`: A — Bearer $CRON_SECRET
- `zenbookRecorder`: D — cronAuthorized() (src/lib/cron-auth.ts) reads only `Authorization: Bearer $CRON_SECRET`, timing-safe, an unset secret matching nobody; a cookie is not a secret; a Spotify bearer is not the secret → 401
- `cronjobOrg`: D — CRON_SECRET_EXT is unknown to cronAuthorized() → 401; PLAN §5.5 keeps it out of every cron route but sync and health [F7]

### GET /api/cron/store-bench

- File: `src/app/api/cron/store-bench/route.ts`. Gate today: `src/app/api/cron/store-bench/route.ts:12`.
- Does, when allowed: timed reads of the core or telemetry store; the reply names the store's host, never a token.
- Calls (from the source): store `forUser`; via `cronAuthorized`, `phase1Owner`.
- `anon`: D — cronAuthorized() (src/lib/cron-auth.ts) reads only `Authorization: Bearer $CRON_SECRET`, timing-safe, an unset secret matching nobody; a cookie is not a secret; no header → 401
- `rem`: D — cronAuthorized() (src/lib/cron-auth.ts) reads only `Authorization: Bearer $CRON_SECRET`, timing-safe, an unset secret matching nobody; a cookie is not a secret; Rem's cookie → 401
- `friendA`, `friendB`, `revoked`, `staleSecret`, `staleLogout`, `forged`: D — cronAuthorized() (src/lib/cron-auth.ts) reads only `Authorization: Bearer $CRON_SECRET`, timing-safe, an unset secret matching nobody; a cookie is not a secret; a cookie → 401
- `vercelCron`, `zenbookPinger`: A — Bearer $CRON_SECRET
- `zenbookRecorder`: D — cronAuthorized() (src/lib/cron-auth.ts) reads only `Authorization: Bearer $CRON_SECRET`, timing-safe, an unset secret matching nobody; a cookie is not a secret; a Spotify bearer is not the secret → 401
- `cronjobOrg`: D — CRON_SECRET_EXT is unknown to cronAuthorized() → 401; PLAN §5.5 keeps it out of every cron route but sync and health [F7]

### GET /api/cron/health

- File: `src/app/api/cron/health/route.ts`. Gate today: `src/app/api/cron/health/route.ts:18`.
- Does, when allowed: the hourly health check: the owner's capture health, the daily stamp, the pace verdict, isolation events, the budget mode and the CPU meter's last write; replies ok/reasons/unchecked and nothing about anyone's listening.
- Calls (from the source): store `forUser`, `getBudgetMode`, `isolationEventsAfter`, `readBudgetDay`, `readMeter`; via `worstMode`, `cronCaller`, `healthVerdict`, `phase1Owner`.
- `anon`: D — cronCaller() (src/lib/cron-auth.ts) reads only `Authorization: Bearer $CRON_SECRET` (the Zenbook) or `Bearer $CRON_SECRET_EXT` (cron-job.org), timing-safe, an unset secret matching nobody; a cookie is not a secret; no header → 401
- `rem`: D — cronCaller() (src/lib/cron-auth.ts) reads only `Authorization: Bearer $CRON_SECRET` (the Zenbook) or `Bearer $CRON_SECRET_EXT` (cron-job.org), timing-safe, an unset secret matching nobody; a cookie is not a secret; Rem's cookie → 401
- `friendA`, `friendB`, `revoked`, `staleSecret`, `staleLogout`, `forged`: D — cronCaller() (src/lib/cron-auth.ts) reads only `Authorization: Bearer $CRON_SECRET` (the Zenbook) or `Bearer $CRON_SECRET_EXT` (cron-job.org), timing-safe, an unset secret matching nobody; a cookie is not a secret; a cookie → 401
- `vercelCron`, `zenbookPinger`: A — cronCaller(): Bearer $CRON_SECRET (src/lib/cron-auth.ts)
- `zenbookRecorder`: D — cronCaller() (src/lib/cron-auth.ts) reads only `Authorization: Bearer $CRON_SECRET` (the Zenbook) or `Bearer $CRON_SECRET_EXT` (cron-job.org), timing-safe, an unset secret matching nobody; a cookie is not a secret; a Spotify bearer is not the secret → 401
- `cronjobOrg`: A — cronCaller(): Bearer $CRON_SECRET_EXT opens this route and /api/cron/sync only (PLAN §5.5)

### GET /api/auth/session

- File: `src/app/api/auth/[...nextauth]/route.ts`. Gate today: `src/lib/auth.ts:338`.
- Does, when allowed: answers the cookie's own session (name, email, expiry, error; never a token) and re-issues the cookie with a fresh 30 days.
- Calls (from the source): via `Auth.js`.
- `anon`: D — no cookie → null
- `rem`: A — the cookie decodes; the session callback adds `uid`, `admin` and `error` (tokens stay off the session, SECURITY.md)
- `friendA`, `friendB`: I — the jwt callback's identity check refuses a uid that is not OWNER_UID → no session (null)
- `revoked`: D — the jwt callback's identity check refuses a uid that is not OWNER_UID → no session (null)
- `vercelCron`, `zenbookPinger`, `zenbookRecorder`, `cronjobOrg`: D — carries no session cookie; user entry points read only the cookie, so auth() is null and the Authorization header is never consulted
- `staleSecret`, `forged`: D — the JWE does not decrypt under the current AUTH_SECRET, so Auth.js answers no session (auth() null)
- `staleLogout`: D ←a P4a — none: the copied cookie still decodes and is re-issued with a fresh 30 days (F3) [F3]

### POST /api/auth/session

- File: `src/app/api/auth/[...nextauth]/route.ts`. Gate today: `src/lib/auth.ts:338`.
- Does, when allowed: Auth.js's session update (CSRF-checked): the jwt callback takes no `trigger` and drops the posted data, so it answers and re-issues exactly as GET /api/auth/session does.
- Calls (from the source): via `Auth.js`.
- `anon`: D — no cookie → null
- `rem`: A — the cookie decodes; the session callback adds `uid`, `admin` and `error` (tokens stay off the session, SECURITY.md)
- `friendA`, `friendB`: I — the jwt callback's identity check refuses a uid that is not OWNER_UID → no session (null)
- `revoked`: D — the jwt callback's identity check refuses a uid that is not OWNER_UID → no session (null)
- `vercelCron`, `zenbookPinger`, `zenbookRecorder`, `cronjobOrg`: D — carries no session cookie; user entry points read only the cookie, so auth() is null and the Authorization header is never consulted
- `staleSecret`, `forged`: D — the JWE does not decrypt under the current AUTH_SECRET, so Auth.js answers no session (auth() null)
- `staleLogout`: D ←a P4a — none: the copied cookie still decodes and is re-issued with a fresh 30 days (F3) [F3]

### GET /api/auth/csrf

- File: `src/app/api/auth/[...nextauth]/route.ts`. Gate today: none (public).
- Does, when allowed: issues Auth.js's CSRF token and cookie.
- Calls (from the source): via `Auth.js`.
- `anon`, `rem`, `friendA`, `friendB`, `revoked`, `vercelCron`, `zenbookPinger`, `zenbookRecorder`, `cronjobOrg`, `staleSecret`, `staleLogout`, `forged`: A — public: Auth.js's double-submit token

### GET /api/auth/providers

- File: `src/app/api/auth/[...nextauth]/route.ts`. Gate today: none (public).
- Does, when allowed: lists the configured provider (Spotify).
- Calls (from the source): via `Auth.js`.
- `anon`, `rem`, `friendA`, `friendB`, `revoked`, `vercelCron`, `zenbookPinger`, `zenbookRecorder`, `cronjobOrg`, `staleSecret`, `staleLogout`, `forged`: A — public: provider metadata

### GET /api/auth/signin

- File: `src/app/api/auth/[...nextauth]/route.ts`. Gate today: none (public).
- Does, when allowed: redirects to /login with the callbackUrl (pages.signIn, src/lib/auth.ts); reads and writes nothing.
- Calls (from the source): via `Auth.js`.
- `anon`, `rem`, `friendA`, `friendB`, `revoked`, `vercelCron`, `zenbookPinger`, `zenbookRecorder`, `cronjobOrg`, `staleSecret`, `staleLogout`, `forged`: A — public: a redirect to the sign-in page

### GET /api/auth/signout

- File: `src/app/api/auth/[...nextauth]/route.ts`. Gate today: none (public).
- Does, when allowed: renders Auth.js's sign-out confirmation page (no signOut page is configured), whose form posts to POST /api/auth/signout; reads and writes nothing.
- Calls (from the source): via `Auth.js`.
- `anon`, `rem`, `friendA`, `friendB`, `revoked`, `vercelCron`, `zenbookPinger`, `zenbookRecorder`, `cronjobOrg`, `staleSecret`, `staleLogout`, `forged`: A — public: static HTML; the sign-out itself is the CSRF-checked POST

### GET /api/auth/error

- File: `src/app/api/auth/[...nextauth]/route.ts`. Gate today: none (public).
- Does, when allowed: redirects to /login?error=<code> (pages.error, src/lib/auth.ts); reads and writes nothing.
- Calls (from the source): via `Auth.js`.
- `anon`, `rem`, `friendA`, `friendB`, `revoked`, `vercelCron`, `zenbookPinger`, `zenbookRecorder`, `cronjobOrg`, `staleSecret`, `staleLogout`, `forged`: A — public: a redirect to the sign-in page with the error code

### GET /api/auth/verify-request

- File: `src/app/api/auth/[...nextauth]/route.ts`. Gate today: none (public).
- Does, when allowed: renders Auth.js's check-your-email page (no verifyRequest page is configured; the app has no email provider); reads and writes nothing.
- Calls (from the source): via `Auth.js`.
- `anon`, `rem`, `friendA`, `friendB`, `revoked`, `vercelCron`, `zenbookPinger`, `zenbookRecorder`, `cronjobOrg`, `staleSecret`, `staleLogout`, `forged`: A — public: static HTML

### GET /api/auth/webauthn-options

- File: `src/app/api/auth/[...nextauth]/route.ts`. Gate today: none (public).
- Does, when allowed: no WebAuthn provider is configured, so Auth.js answers every caller with a redirect to /login?error=Configuration; reads and writes nothing.
- Calls (from the source): via `Auth.js`.
- `anon`, `rem`, `friendA`, `friendB`, `revoked`, `vercelCron`, `zenbookPinger`, `zenbookRecorder`, `cronjobOrg`, `staleSecret`, `staleLogout`, `forged`: A — public: the configuration error, the same for everyone

### POST /api/auth/signin/spotify

- File: `src/app/api/auth/[...nextauth]/route.ts`. Gate today: none (public).
- Does, when allowed: starts OAuth: state and PKCE cookies, a redirect to accounts.spotify.com.
- Calls (from the source): via `Auth.js`.
- `anon`, `rem`, `friendA`, `friendB`, `revoked`, `vercelCron`, `zenbookPinger`, `zenbookRecorder`, `cronjobOrg`, `staleSecret`, `staleLogout`, `forged`: A — public: anyone may start a sign-in; the callback decides

### GET /api/auth/callback/spotify

- File: `src/app/api/auth/[...nextauth]/route.ts`. Gate today: `src/lib/auth.ts:203`.
- Does, when allowed: finishes OAuth: exchanges the code, reads /v1/me uncached-by-design, runs signIn (owner only), writes the token row, sets the session cookie.
- Calls (from the source): via `Auth.js`.
- `anon`: D — a stranger off the dev-mode allowlist: /v1/me 403 → /login?error=SpotifyNotRegistered, nothing written
- `rem`: A — SPOTIFY_OWNER_ID matches → the token row is written and a cookie set
- `friendA`, `friendB`: I — owner-only signIn (src/lib/owner.ts) → AccessDenied before the token write; from P4a an invite claim gives them their own uid and row
- `revoked`: D — owner-only signIn → AccessDenied; from P2 a disabled row is refused with 'ask Rem'
- `vercelCron`, `zenbookPinger`, `zenbookRecorder`, `cronjobOrg`: D — a callback with no state or PKCE cookie → Auth.js InvalidCheck → /login?error=
- `staleSecret`, `staleLogout`, `forged`: D — a replayed callback URL with Rem's code but no state cookie → InvalidCheck

### POST /api/auth/callback/spotify

- File: `src/app/api/auth/[...nextauth]/route.ts`. Gate today: `src/lib/auth.ts:203`.
- Does, when allowed: the GET callback by POST: Auth.js runs the same callback on the URL's code and state (Spotify's provider is not form_post), with the same signIn, token write and cookie.
- Calls (from the source): via `Auth.js`.
- `anon`: D — a stranger off the dev-mode allowlist: /v1/me 403 → /login?error=SpotifyNotRegistered, nothing written
- `rem`: A — SPOTIFY_OWNER_ID matches → the token row is written and a cookie set
- `friendA`, `friendB`: I — owner-only signIn (src/lib/owner.ts) → AccessDenied before the token write; from P4a an invite claim gives them their own uid and row
- `revoked`: D — owner-only signIn → AccessDenied; from P2 a disabled row is refused with 'ask Rem'
- `vercelCron`, `zenbookPinger`, `zenbookRecorder`, `cronjobOrg`: D — a callback with no state or PKCE cookie → Auth.js InvalidCheck → /login?error=
- `staleSecret`, `staleLogout`, `forged`: D — a replayed callback URL with Rem's code but no state cookie → InvalidCheck

### POST /api/auth/signout

- File: `src/app/api/auth/[...nextauth]/route.ts`. Gate today: none (public).
- Does, when allowed: deletes this browser's session cookie (CSRF-checked); touches no store row.
- Calls (from the source): via `Auth.js`.
- `anon`, `rem`, `friendA`, `friendB`, `revoked`, `vercelCron`, `zenbookPinger`, `zenbookRecorder`, `cronjobOrg`, `staleSecret`, `staleLogout`, `forged`: A — public: only clears the caller's own cookie

### action login

- File: `src/app/(app)/actions.ts`. Gate today: none (public).
- Does, when allowed: starts OAuth (signIn('spotify')): a redirect to accounts.spotify.com.
- Calls (from the source): via `signIn`.
- `anon`, `rem`, `friendA`, `friendB`, `revoked`, `vercelCron`, `zenbookPinger`, `zenbookRecorder`, `cronjobOrg`, `staleSecret`, `staleLogout`, `forged`: A — public: starting a sign-in reads and writes nothing

### action logout

- File: `src/app/(app)/actions.ts`. Gate today: `src/app/(app)/actions.ts:66`.
- Does, when allowed: deletes the gated user's Spotify token row (after the response) and this browser's cookie.
- Calls (from the source): store `forUser`; via `signOut`, `requireActionUser`.
- `anon`, `revoked`, `vercelCron`, `zenbookPinger`, `zenbookRecorder`, `cronjobOrg`, `staleSecret`, `forged`: D — requireActionUser refuses → only this browser's cookie is cleared; no token row is touched
- `rem`: A — the owner signing out: clears his own token row, which stops capture (RULINGS Oct 15 1:33 PM)
- `friendA`, `friendB`: I — requireActionUser refuses → only this browser's cookie is cleared; no token row is touched
- `staleLogout`: D — requireActionUser refuses a session whose grant is gone; nothing to clear either

### action mergeAction

- File: `src/app/(app)/actions.ts`. Gate today: `src/app/(app)/actions.ts:115`.
- Does, when allowed: creates a playlist from several on Rem's account; records it in playlists.
- Calls (from the source): store `forUser`; Spotify `mergePlaylists`; via `requireActionUser`, `getSpotify`.
- `anon`: D — requireActionUser: no session → { ok: false } before any read
- `rem`: A — the owner's session: the identity check allows OWNER_UID, Phase 1's one user (src/lib/identity.ts)
- `friendA`, `friendB`: I — requireUser: Phase 1's identity check knows one uid, OWNER_UID, so this cookie's uid is refused (the jwt callback signs it out) before any read
- `revoked`: D — requireUser: Phase 1's identity check knows one uid, OWNER_UID, so this cookie's uid is refused (the jwt callback signs it out) before any read
- `vercelCron`, `zenbookPinger`, `zenbookRecorder`, `cronjobOrg`: D — carries no session cookie; user entry points read only the cookie, so auth() is null and the Authorization header is never consulted
- `staleSecret`, `forged`: D — the JWE does not decrypt under the current AUTH_SECRET, so Auth.js answers no session (auth() null)
- `staleLogout`: D — the token row is gone, so the jwt callback sets session.error and requireUser refuses it, the pages' rule (PLAN §5.4)

### action saveQueueAction

- File: `src/app/(app)/actions.ts`. Gate today: `src/app/(app)/actions.ts:252`.
- Does, when allowed: reads Rem's queue and saves it as a new playlist; records it.
- Calls (from the source): store `forUser`; Spotify `saveQueue`; via `getValidAccessTokenFor`, `requireActionUser`, `getSpotify`, `spotifyClient`.
- `anon`: D — requireActionUser: no session → { ok: false } before any read
- `rem`: A — the owner's session: the identity check allows OWNER_UID, Phase 1's one user (src/lib/identity.ts)
- `friendA`, `friendB`: I — requireUser: Phase 1's identity check knows one uid, OWNER_UID, so this cookie's uid is refused (the jwt callback signs it out) before any read
- `revoked`: D — requireUser: Phase 1's identity check knows one uid, OWNER_UID, so this cookie's uid is refused (the jwt callback signs it out) before any read
- `vercelCron`, `zenbookPinger`, `zenbookRecorder`, `cronjobOrg`: D — carries no session cookie; user entry points read only the cookie, so auth() is null and the Authorization header is never consulted
- `staleSecret`, `forged`: D — the JWE does not decrypt under the current AUTH_SECRET, so Auth.js answers no session (auth() null)
- `staleLogout`: D — the token row is gone, so the jwt callback sets session.error and requireUser refuses it, the pages' rule (PLAN §5.4)

### action subtractPreviewAction

- File: `src/app/(app)/actions.ts`. Gate today: `src/app/(app)/actions.ts:324`.
- Does, when allowed: reads cached (or live) tracks of the named playlists; returns the set difference.
- Calls (from the source): store `forUser`; Spotify `playlistTracks`; via `requireActionUser`, `getSpotify`, `intersect`, `keyOf`, `subtract`.
- `anon`: D — requireActionUser: no session → { ok: false } before any read
- `rem`: A — the owner's session: the identity check allows OWNER_UID, Phase 1's one user (src/lib/identity.ts)
- `friendA`, `friendB`: I — requireUser: Phase 1's identity check knows one uid, OWNER_UID, so this cookie's uid is refused (the jwt callback signs it out) before any read
- `revoked`: D — requireUser: Phase 1's identity check knows one uid, OWNER_UID, so this cookie's uid is refused (the jwt callback signs it out) before any read
- `vercelCron`, `zenbookPinger`, `zenbookRecorder`, `cronjobOrg`: D — carries no session cookie; user entry points read only the cookie, so auth() is null and the Authorization header is never consulted
- `staleSecret`, `forged`: D — the JWE does not decrypt under the current AUTH_SECRET, so Auth.js answers no session (auth() null)
- `staleLogout`: D — the token row is gone, so the jwt callback sets session.error and requireUser refuses it, the pages' rule (PLAN §5.4)

### action saveCompareDiffAction

- File: `src/app/(app)/actions.ts`. Gate today: `src/app/(app)/actions.ts:368`.
- Does, when allowed: creates a playlist on Rem's account from the given uris; records it.
- Calls (from the source): store `forUser`; Spotify `createFromUris`; via `requireActionUser`, `getSpotify`.
- `anon`: D — requireActionUser: no session → { ok: false } before any read
- `rem`: A — the owner's session: the identity check allows OWNER_UID, Phase 1's one user (src/lib/identity.ts)
- `friendA`, `friendB`: I — requireUser: Phase 1's identity check knows one uid, OWNER_UID, so this cookie's uid is refused (the jwt callback signs it out) before any read
- `revoked`: D — requireUser: Phase 1's identity check knows one uid, OWNER_UID, so this cookie's uid is refused (the jwt callback signs it out) before any read
- `vercelCron`, `zenbookPinger`, `zenbookRecorder`, `cronjobOrg`: D — carries no session cookie; user entry points read only the cookie, so auth() is null and the Authorization header is never consulted
- `staleSecret`, `forged`: D — the JWE does not decrypt under the current AUTH_SECRET, so Auth.js answers no session (auth() null)
- `staleLogout`: D — the token row is gone, so the jwt callback sets session.error and requireUser refuses it, the pages' rule (PLAN §5.4)

### action addToQueueAction

- File: `src/app/(app)/actions.ts`. Gate today: `src/app/(app)/actions.ts:388`.
- Does, when allowed: adds a track to Rem's playback queue.
- Calls (from the source): Spotify `addToQueue`; via `requireActionUser`, `getSpotify`.
- `anon`: D — requireActionUser: no session → { ok: false } before any read
- `rem`: A — the owner's session: the identity check allows OWNER_UID, Phase 1's one user (src/lib/identity.ts)
- `friendA`, `friendB`: I — requireUser: Phase 1's identity check knows one uid, OWNER_UID, so this cookie's uid is refused (the jwt callback signs it out) before any read
- `revoked`: D — requireUser: Phase 1's identity check knows one uid, OWNER_UID, so this cookie's uid is refused (the jwt callback signs it out) before any read
- `vercelCron`, `zenbookPinger`, `zenbookRecorder`, `cronjobOrg`: D — carries no session cookie; user entry points read only the cookie, so auth() is null and the Authorization header is never consulted
- `staleSecret`, `forged`: D — the JWE does not decrypt under the current AUTH_SECRET, so Auth.js answers no session (auth() null)
- `staleLogout`: D — the token row is gone, so the jwt callback sets session.error and requireUser refuses it, the pages' rule (PLAN §5.4)

### action playTrackAction

- File: `src/app/(app)/actions.ts`. Gate today: `src/app/(app)/actions.ts:405`.
- Does, when allowed: starts a track on Rem's active device.
- Calls (from the source): Spotify `playTracks`; via `requireActionUser`, `getSpotify`.
- `anon`: D — requireActionUser: no session → { ok: false } before any read
- `rem`: A — the owner's session: the identity check allows OWNER_UID, Phase 1's one user (src/lib/identity.ts)
- `friendA`, `friendB`: I — requireUser: Phase 1's identity check knows one uid, OWNER_UID, so this cookie's uid is refused (the jwt callback signs it out) before any read
- `revoked`: D — requireUser: Phase 1's identity check knows one uid, OWNER_UID, so this cookie's uid is refused (the jwt callback signs it out) before any read
- `vercelCron`, `zenbookPinger`, `zenbookRecorder`, `cronjobOrg`: D — carries no session cookie; user entry points read only the cookie, so auth() is null and the Authorization header is never consulted
- `staleSecret`, `forged`: D — the JWE does not decrypt under the current AUTH_SECRET, so Auth.js answers no session (auth() null)
- `staleLogout`: D — the token row is gone, so the jwt callback sets session.error and requireUser refuses it, the pages' rule (PLAN §5.4)

### action playFromPlaylistAction

- File: `src/app/(app)/actions.ts`. Gate today: `src/app/(app)/actions.ts:426`.
- Does, when allowed: starts a playlist at a track on Rem's device.
- Calls (from the source): Spotify `playContext`; via `requireActionUser`, `getSpotify`.
- `anon`: D — requireActionUser: no session → { ok: false } before any read
- `rem`: A — the owner's session: the identity check allows OWNER_UID, Phase 1's one user (src/lib/identity.ts)
- `friendA`, `friendB`: I — requireUser: Phase 1's identity check knows one uid, OWNER_UID, so this cookie's uid is refused (the jwt callback signs it out) before any read
- `revoked`: D — requireUser: Phase 1's identity check knows one uid, OWNER_UID, so this cookie's uid is refused (the jwt callback signs it out) before any read
- `vercelCron`, `zenbookPinger`, `zenbookRecorder`, `cronjobOrg`: D — carries no session cookie; user entry points read only the cookie, so auth() is null and the Authorization header is never consulted
- `staleSecret`, `forged`: D — the JWE does not decrypt under the current AUTH_SECRET, so Auth.js answers no session (auth() null)
- `staleLogout`: D — the token row is gone, so the jwt callback sets session.error and requireUser refuses it, the pages' rule (PLAN §5.4)

### action playPlaylistAction

- File: `src/app/(app)/actions.ts`. Gate today: `src/app/(app)/actions.ts:601`.
- Does, when allowed: starts a playlist on Rem's device.
- Calls (from the source): Spotify `playContext`; via `requireActionUser`, `getSpotify`.
- `anon`: D — requireActionUser: no session → { ok: false } before any read
- `rem`: A — the owner's session: the identity check allows OWNER_UID, Phase 1's one user (src/lib/identity.ts)
- `friendA`, `friendB`: I — requireUser: Phase 1's identity check knows one uid, OWNER_UID, so this cookie's uid is refused (the jwt callback signs it out) before any read
- `revoked`: D — requireUser: Phase 1's identity check knows one uid, OWNER_UID, so this cookie's uid is refused (the jwt callback signs it out) before any read
- `vercelCron`, `zenbookPinger`, `zenbookRecorder`, `cronjobOrg`: D — carries no session cookie; user entry points read only the cookie, so auth() is null and the Authorization header is never consulted
- `staleSecret`, `forged`: D — the JWE does not decrypt under the current AUTH_SECRET, so Auth.js answers no session (auth() null)
- `staleLogout`: D — the token row is gone, so the jwt callback sets session.error and requireUser refuses it, the pages' rule (PLAN §5.4)

### action saveToLikedAction

- File: `src/app/(app)/actions.ts`. Gate today: `src/app/(app)/actions.ts:477`.
- Does, when allowed: saves a track to Rem's Liked Songs.
- Calls (from the source): Spotify `saveTrack`; via `requireActionUser`, `getSpotify`.
- `anon`: D — requireActionUser: no session → { ok: false } before any read
- `rem`: A — the owner's session: the identity check allows OWNER_UID, Phase 1's one user (src/lib/identity.ts)
- `friendA`, `friendB`: I — requireUser: Phase 1's identity check knows one uid, OWNER_UID, so this cookie's uid is refused (the jwt callback signs it out) before any read
- `revoked`: D — requireUser: Phase 1's identity check knows one uid, OWNER_UID, so this cookie's uid is refused (the jwt callback signs it out) before any read
- `vercelCron`, `zenbookPinger`, `zenbookRecorder`, `cronjobOrg`: D — carries no session cookie; user entry points read only the cookie, so auth() is null and the Authorization header is never consulted
- `staleSecret`, `forged`: D — the JWE does not decrypt under the current AUTH_SECRET, so Auth.js answers no session (auth() null)
- `staleLogout`: D — the token row is gone, so the jwt callback sets session.error and requireUser refuses it, the pages' rule (PLAN §5.4)

### action removeFromPlaylistAction

- File: `src/app/(app)/actions.ts`. Gate today: `src/app/(app)/actions.ts:500`.
- Does, when allowed: removes a track from one of Rem's playlists; rewrites the cached copy.
- Calls (from the source): store `forUser`; Spotify `playlist`, `playlistTracks`, `removeFromPlaylist`, `addItemsAt`; via `requireActionUser`, `getSpotify`, `reinsertPositions`.
- `anon`: D — requireActionUser: no session → { ok: false } before any read
- `rem`: A — the owner's session: the identity check allows OWNER_UID, Phase 1's one user (src/lib/identity.ts)
- `friendA`, `friendB`: I — requireUser: Phase 1's identity check knows one uid, OWNER_UID, so this cookie's uid is refused (the jwt callback signs it out) before any read
- `revoked`: D — requireUser: Phase 1's identity check knows one uid, OWNER_UID, so this cookie's uid is refused (the jwt callback signs it out) before any read
- `vercelCron`, `zenbookPinger`, `zenbookRecorder`, `cronjobOrg`: D — carries no session cookie; user entry points read only the cookie, so auth() is null and the Authorization header is never consulted
- `staleSecret`, `forged`: D — the JWE does not decrypt under the current AUTH_SECRET, so Auth.js answers no session (auth() null)
- `staleLogout`: D — the token row is gone, so the jwt callback sets session.error and requireUser refuses it, the pages' rule (PLAN §5.4)

### action playerSetPlayingAction

- File: `src/app/(app)/actions.ts`. Gate today: `src/app/(app)/actions.ts:601`.
- Does, when allowed: pauses or resumes Rem's playback.
- Calls (from the source): Spotify `resumePlayback`, `pausePlayback`; via `requireActionUser`, `getSpotify`.
- `anon`: D — requireActionUser: no session → { ok: false } before any read
- `rem`: A — the owner's session: the identity check allows OWNER_UID, Phase 1's one user (src/lib/identity.ts)
- `friendA`, `friendB`: I — requireUser: Phase 1's identity check knows one uid, OWNER_UID, so this cookie's uid is refused (the jwt callback signs it out) before any read
- `revoked`: D — requireUser: Phase 1's identity check knows one uid, OWNER_UID, so this cookie's uid is refused (the jwt callback signs it out) before any read
- `vercelCron`, `zenbookPinger`, `zenbookRecorder`, `cronjobOrg`: D — carries no session cookie; user entry points read only the cookie, so auth() is null and the Authorization header is never consulted
- `staleSecret`, `forged`: D — the JWE does not decrypt under the current AUTH_SECRET, so Auth.js answers no session (auth() null)
- `staleLogout`: D — the token row is gone, so the jwt callback sets session.error and requireUser refuses it, the pages' rule (PLAN §5.4)

### action playPlaylistTrackAction

- File: `src/app/(app)/actions.ts`. Gate today: `src/app/(app)/actions.ts:601`.
- Does, when allowed: plays a track within a playlist on Rem's device.
- Calls (from the source): Spotify `playContext`; via `requireActionUser`, `getSpotify`.
- `anon`: D — requireActionUser: no session → { ok: false } before any read
- `rem`: A — the owner's session: the identity check allows OWNER_UID, Phase 1's one user (src/lib/identity.ts)
- `friendA`, `friendB`: I — requireUser: Phase 1's identity check knows one uid, OWNER_UID, so this cookie's uid is refused (the jwt callback signs it out) before any read
- `revoked`: D — requireUser: Phase 1's identity check knows one uid, OWNER_UID, so this cookie's uid is refused (the jwt callback signs it out) before any read
- `vercelCron`, `zenbookPinger`, `zenbookRecorder`, `cronjobOrg`: D — carries no session cookie; user entry points read only the cookie, so auth() is null and the Authorization header is never consulted
- `staleSecret`, `forged`: D — the JWE does not decrypt under the current AUTH_SECRET, so Auth.js answers no session (auth() null)
- `staleLogout`: D — the token row is gone, so the jwt callback sets session.error and requireUser refuses it, the pages' rule (PLAN §5.4)

### action resumePlaylistAction

- File: `src/app/(app)/actions.ts`. Gate today: `src/app/(app)/actions.ts:655`.
- Does, when allowed: reads the playlist's cached order and Rem's plays in it; starts playback after the last one.
- Calls (from the source): store `forUser`; Spotify `playlistTracks`, `playContext`; via `requireActionUser`, `getSpotify`.
- `anon`: D — requireActionUser: no session → { ok: false } before any read
- `rem`: A — the owner's session: the identity check allows OWNER_UID, Phase 1's one user (src/lib/identity.ts)
- `friendA`, `friendB`: I — requireUser: Phase 1's identity check knows one uid, OWNER_UID, so this cookie's uid is refused (the jwt callback signs it out) before any read
- `revoked`: D — requireUser: Phase 1's identity check knows one uid, OWNER_UID, so this cookie's uid is refused (the jwt callback signs it out) before any read
- `vercelCron`, `zenbookPinger`, `zenbookRecorder`, `cronjobOrg`: D — carries no session cookie; user entry points read only the cookie, so auth() is null and the Authorization header is never consulted
- `staleSecret`, `forged`: D — the JWE does not decrypt under the current AUTH_SECRET, so Auth.js answers no session (auth() null)
- `staleLogout`: D — the token row is gone, so the jwt callback sets session.error and requireUser refuses it, the pages' rule (PLAN §5.4)

### action startCleanAction

- File: `src/app/(app)/actions.ts`. Gate today: `src/app/(app)/actions.ts:150`.
- Does, when allowed: dedupes a playlist into a new one on Rem's account (and a backup); takes a clean:<id> lock; a background reconcile task.
- Calls (from the source): store `forUser`; via `getValidAccessTokenFor`, `readSpotifyAccessToken`, `requireActionUser`, `spotifyClient`, `runTask`, `taskDone`, `cleanPhase1`, `reconcileClean`.
- `anon`: D — requireActionUser: no session → { ok: false } before any read
- `rem`: A — the owner's session: the identity check allows OWNER_UID, Phase 1's one user (src/lib/identity.ts)
- `friendA`, `friendB`: I — requireUser: Phase 1's identity check knows one uid, OWNER_UID, so this cookie's uid is refused (the jwt callback signs it out) before any read
- `revoked`: D — requireUser: Phase 1's identity check knows one uid, OWNER_UID, so this cookie's uid is refused (the jwt callback signs it out) before any read
- `vercelCron`, `zenbookPinger`, `zenbookRecorder`, `cronjobOrg`: D — carries no session cookie; user entry points read only the cookie, so auth() is null and the Authorization header is never consulted
- `staleSecret`, `forged`: D — the JWE does not decrypt under the current AUTH_SECRET, so Auth.js answers no session (auth() null)
- `staleLogout`: D — the token row is gone, so the jwt callback sets session.error and requireUser refuses it, the pages' rule (PLAN §5.4)

### action deletePlaylistAction

- File: `src/app/(app)/actions.ts`. Gate today: `src/app/(app)/actions.ts:217`.
- Does, when allowed: unfollows a playlist on Rem's account and deletes it from the store.
- Calls (from the source): store `forUser`; Spotify `deletePlaylist`; via `getValidAccessTokenFor`, `readSpotifyAccessToken`, `requireActionUser`, `spotifyClient`, `runTask`, `taskDone`, `syncLibrary`.
- `anon`: D — requireActionUser: no session → { ok: false } before any read
- `rem`: A — the owner's session: the identity check allows OWNER_UID, Phase 1's one user (src/lib/identity.ts)
- `friendA`, `friendB`: I — requireUser: Phase 1's identity check knows one uid, OWNER_UID, so this cookie's uid is refused (the jwt callback signs it out) before any read
- `revoked`: D — requireUser: Phase 1's identity check knows one uid, OWNER_UID, so this cookie's uid is refused (the jwt callback signs it out) before any read
- `vercelCron`, `zenbookPinger`, `zenbookRecorder`, `cronjobOrg`: D — carries no session cookie; user entry points read only the cookie, so auth() is null and the Authorization header is never consulted
- `staleSecret`, `forged`: D — the JWE does not decrypt under the current AUTH_SECRET, so Auth.js answers no session (auth() null)
- `staleLogout`: D — the token row is gone, so the jwt callback sets session.error and requireUser refuses it, the pages' rule (PLAN §5.4)

### action trackMenuAction

- File: `src/app/(app)/actions.ts`. Gate today: `src/app/(app)/actions.ts:451`.
- Does, when allowed: looks a track up by name and artist in Rem's library, with the playlists that hold it.
- Calls (from the source): store `forUser`; via `requireActionUser`.
- `anon`: D — requireActionUser: no session → { ok: false } before any read
- `rem`: A — the owner's session: the identity check allows OWNER_UID, Phase 1's one user (src/lib/identity.ts)
- `friendA`, `friendB`: I — requireUser: Phase 1's identity check knows one uid, OWNER_UID, so this cookie's uid is refused (the jwt callback signs it out) before any read
- `revoked`: D — requireUser: Phase 1's identity check knows one uid, OWNER_UID, so this cookie's uid is refused (the jwt callback signs it out) before any read
- `vercelCron`, `zenbookPinger`, `zenbookRecorder`, `cronjobOrg`: D — carries no session cookie; user entry points read only the cookie, so auth() is null and the Authorization header is never consulted
- `staleSecret`, `forged`: D — the JWE does not decrypt under the current AUTH_SECRET, so Auth.js answers no session (auth() null)
- `staleLogout`: D — the token row is gone, so the jwt callback sets session.error and requireUser refuses it, the pages' rule (PLAN §5.4)

### action dockDataAction

- File: `src/app/(app)/history-actions.ts`. Gate today: `src/app/(app)/history-actions.ts:31`.
- Does, when allowed: reads every stored playlist, me_id, the clean-backup preference and the sync stamp.
- Calls (from the source): store `forUser`; via `requireActionUser`.
- `anon`: D — gatedRead(): requireActionUser refused → an empty answer before any read
- `rem`: A — the owner's session: the identity check allows OWNER_UID, Phase 1's one user (src/lib/identity.ts)
- `friendA`, `friendB`: I — requireUser: Phase 1's identity check knows one uid, OWNER_UID, so this cookie's uid is refused (the jwt callback signs it out) before any read
- `revoked`: D — requireUser: Phase 1's identity check knows one uid, OWNER_UID, so this cookie's uid is refused (the jwt callback signs it out) before any read
- `vercelCron`, `zenbookPinger`, `zenbookRecorder`, `cronjobOrg`: D — carries no session cookie; user entry points read only the cookie, so auth() is null and the Authorization header is never consulted
- `staleSecret`, `forged`: D — the JWE does not decrypt under the current AUTH_SECRET, so Auth.js answers no session (auth() null)
- `staleLogout`: D — the token row is gone, so the jwt callback sets session.error and requireUser refuses it, the pages' rule (PLAN §5.4)

### action dayTracksAction

- File: `src/app/(app)/history-actions.ts`. Gate today: `src/app/(app)/history-actions.ts:31`.
- Does, when allowed: reads one day's plays.
- Calls (from the source): store `forUser`; via `requireActionUser`, `tzOffsetMinutes`.
- `anon`: D — gatedRead(): requireActionUser refused → an empty answer before any read
- `rem`: A — the owner's session: the identity check allows OWNER_UID, Phase 1's one user (src/lib/identity.ts)
- `friendA`, `friendB`: I — requireUser: Phase 1's identity check knows one uid, OWNER_UID, so this cookie's uid is refused (the jwt callback signs it out) before any read
- `revoked`: D — requireUser: Phase 1's identity check knows one uid, OWNER_UID, so this cookie's uid is refused (the jwt callback signs it out) before any read
- `vercelCron`, `zenbookPinger`, `zenbookRecorder`, `cronjobOrg`: D — carries no session cookie; user entry points read only the cookie, so auth() is null and the Authorization header is never consulted
- `staleSecret`, `forged`: D — the JWE does not decrypt under the current AUTH_SECRET, so Auth.js answers no session (auth() null)
- `staleLogout`: D — the token row is gone, so the jwt callback sets session.error and requireUser refuses it, the pages' rule (PLAN §5.4)

### action dailyStatsAction

- File: `src/app/(app)/history-actions.ts`. Gate today: `src/app/(app)/history-actions.ts:31`.
- Does, when allowed: reads per-day play counts for up to 100,000 days.
- Calls (from the source): store `forUser`; via `requireActionUser`, `tzOffsetMinutes`.
- `anon`: D — gatedRead(): requireActionUser refused → an empty answer before any read
- `rem`: A — the owner's session: the identity check allows OWNER_UID, Phase 1's one user (src/lib/identity.ts)
- `friendA`, `friendB`: I — requireUser: Phase 1's identity check knows one uid, OWNER_UID, so this cookie's uid is refused (the jwt callback signs it out) before any read
- `revoked`: D — requireUser: Phase 1's identity check knows one uid, OWNER_UID, so this cookie's uid is refused (the jwt callback signs it out) before any read
- `vercelCron`, `zenbookPinger`, `zenbookRecorder`, `cronjobOrg`: D — carries no session cookie; user entry points read only the cookie, so auth() is null and the Authorization header is never consulted
- `staleSecret`, `forged`: D — the JWE does not decrypt under the current AUTH_SECRET, so Auth.js answers no session (auth() null)
- `staleLogout`: D — the token row is gone, so the jwt callback sets session.error and requireUser refuses it, the pages' rule (PLAN §5.4)

### action allTimePlaysAction

- File: `src/app/(app)/history-actions.ts`. Gate today: `src/app/(app)/history-actions.ts:31`.
- Does, when allowed: reads the 300 most-played tracks.
- Calls (from the source): store `forUser`; via `requireActionUser`.
- `anon`: D — gatedRead(): requireActionUser refused → an empty answer before any read
- `rem`: A — the owner's session: the identity check allows OWNER_UID, Phase 1's one user (src/lib/identity.ts)
- `friendA`, `friendB`: I — requireUser: Phase 1's identity check knows one uid, OWNER_UID, so this cookie's uid is refused (the jwt callback signs it out) before any read
- `revoked`: D — requireUser: Phase 1's identity check knows one uid, OWNER_UID, so this cookie's uid is refused (the jwt callback signs it out) before any read
- `vercelCron`, `zenbookPinger`, `zenbookRecorder`, `cronjobOrg`: D — carries no session cookie; user entry points read only the cookie, so auth() is null and the Authorization header is never consulted
- `staleSecret`, `forged`: D — the JWE does not decrypt under the current AUTH_SECRET, so Auth.js answers no session (auth() null)
- `staleLogout`: D — the token row is gone, so the jwt callback sets session.error and requireUser refuses it, the pages' rule (PLAN §5.4)

### action searchPlaysAction

- File: `src/app/(app)/history-actions.ts`. Gate today: `src/app/(app)/history-actions.ts:31`.
- Does, when allowed: LIKE-searches every play by name or artist.
- Calls (from the source): store `forUser`; via `requireActionUser`.
- `anon`: D — gatedRead(): requireActionUser refused → an empty answer before any read
- `rem`: A — the owner's session: the identity check allows OWNER_UID, Phase 1's one user (src/lib/identity.ts)
- `friendA`, `friendB`: I — requireUser: Phase 1's identity check knows one uid, OWNER_UID, so this cookie's uid is refused (the jwt callback signs it out) before any read
- `revoked`: D — requireUser: Phase 1's identity check knows one uid, OWNER_UID, so this cookie's uid is refused (the jwt callback signs it out) before any read
- `vercelCron`, `zenbookPinger`, `zenbookRecorder`, `cronjobOrg`: D — carries no session cookie; user entry points read only the cookie, so auth() is null and the Authorization header is never consulted
- `staleSecret`, `forged`: D — the JWE does not decrypt under the current AUTH_SECRET, so Auth.js answers no session (auth() null)
- `staleLogout`: D — the token row is gone, so the jwt callback sets session.error and requireUser refuses it, the pages' rule (PLAN §5.4)

### action refreshHistoryAction

- File: `src/app/(app)/history-actions.ts`. Gate today: `src/app/(app)/history-actions.ts:21`.
- Does, when allowed: harvests recently-played with Rem's grant, then re-reads the strip, all-time totals and the visible day.
- Calls (from the source): store `forUser`, `ledgerAdd (w)`; via `afterResponse`, `requireActionUser`, `getSpotify`, `syncRecentPlays`, `currentMode`, `tzOffsetMinutes`.
- `anon`: D — gated(): requireActionUser refused → NO_REFRESH before any read
- `rem`: A — the owner's session: the identity check allows OWNER_UID, Phase 1's one user (src/lib/identity.ts)
- `friendA`, `friendB`: I — requireUser: Phase 1's identity check knows one uid, OWNER_UID, so this cookie's uid is refused (the jwt callback signs it out) before any read
- `revoked`: D — requireUser: Phase 1's identity check knows one uid, OWNER_UID, so this cookie's uid is refused (the jwt callback signs it out) before any read
- `vercelCron`, `zenbookPinger`, `zenbookRecorder`, `cronjobOrg`: D — carries no session cookie; user entry points read only the cookie, so auth() is null and the Authorization header is never consulted
- `staleSecret`, `forged`: D — the JWE does not decrypt under the current AUTH_SECRET, so Auth.js answers no session (auth() null)
- `staleLogout`: D — the token row is gone, so the jwt callback sets session.error and requireUser refuses it, the pages' rule (PLAN §5.4)

### page /home

- File: `src/app/(app)/home/page.tsx`. Gate today: `src/app/(app)/home/page.tsx:71`.
- Does, when allowed: renders the day strip, all-time card and the opening day's rows from the Home payload.
- Calls (from the source): store `forUser`, `getSpotifyCooldownUntil`; via `requirePageUser`, `cookieTzOffsetMinutes`, `tzOffsetMinutes`.
- `anon`: D — requirePageUser: no session → redirect('/login') before any read
- `rem`: A — the owner's session: the identity check allows OWNER_UID, Phase 1's one user (src/lib/identity.ts)
- `friendA`, `friendB`: I — requireUser: Phase 1's identity check knows one uid, OWNER_UID, so this cookie's uid is refused (the jwt callback signs it out) before any read
- `revoked`: D — requireUser: Phase 1's identity check knows one uid, OWNER_UID, so this cookie's uid is refused (the jwt callback signs it out) before any read
- `vercelCron`, `zenbookPinger`, `zenbookRecorder`, `cronjobOrg`: D — carries no session cookie; user entry points read only the cookie, so auth() is null and the Authorization header is never consulted
- `staleSecret`, `forged`: D — the JWE does not decrypt under the current AUTH_SECRET, so Auth.js answers no session (auth() null)
- `staleLogout`: D — the token row is gone, so the jwt callback sets session.error and requireUser refuses it, the pages' rule (PLAN §5.4)

### page /playlists

- File: `src/app/(app)/playlists/page.tsx`. Gate today: `src/app/(app)/playlists/page.tsx:21`.
- Does, when allowed: renders every stored playlist and the unique-song count.
- Calls (from the source): store `forUser`; via `requirePageUser`.
- `anon`: D — requirePageUser: no session → redirect('/login') before any read
- `rem`: A — the owner's session: the identity check allows OWNER_UID, Phase 1's one user (src/lib/identity.ts)
- `friendA`, `friendB`: I — requireUser: Phase 1's identity check knows one uid, OWNER_UID, so this cookie's uid is refused (the jwt callback signs it out) before any read
- `revoked`: D — requireUser: Phase 1's identity check knows one uid, OWNER_UID, so this cookie's uid is refused (the jwt callback signs it out) before any read
- `vercelCron`, `zenbookPinger`, `zenbookRecorder`, `cronjobOrg`: D — carries no session cookie; user entry points read only the cookie, so auth() is null and the Authorization header is never consulted
- `staleSecret`, `forged`: D — the JWE does not decrypt under the current AUTH_SECRET, so Auth.js answers no session (auth() null)
- `staleLogout`: D — the token row is gone, so the jwt callback sets session.error and requireUser refuses it, the pages' rule (PLAN §5.4)

### page /playlists/[id]

- File: `src/app/(app)/playlists/[id]/page.tsx`. Gate today: `src/app/(app)/playlists/[id]/page.tsx:30`.
- Does, when allowed: renders one playlist's cached tracks; a cold playlist is fetched with Rem's grant and cached.
- Calls (from the source): store `forUser`; Spotify `playlist`, `playlistTracks`; via `requirePageUser`, `getSpotify`, `duplicatePositions`, `formatListenTime`.
- `anon`: D — requirePageUser: no session → redirect('/login') before any read
- `rem`: A — the owner's session: the identity check allows OWNER_UID, Phase 1's one user (src/lib/identity.ts)
- `friendA`, `friendB`: I — requireUser: Phase 1's identity check knows one uid, OWNER_UID, so this cookie's uid is refused (the jwt callback signs it out) before any read
- `revoked`: D — requireUser: Phase 1's identity check knows one uid, OWNER_UID, so this cookie's uid is refused (the jwt callback signs it out) before any read
- `vercelCron`, `zenbookPinger`, `zenbookRecorder`, `cronjobOrg`: D — carries no session cookie; user entry points read only the cookie, so auth() is null and the Authorization header is never consulted
- `staleSecret`, `forged`: D — the JWE does not decrypt under the current AUTH_SECRET, so Auth.js answers no session (auth() null)
- `staleLogout`: D — the token row is gone, so the jwt callback sets session.error and requireUser refuses it, the pages' rule (PLAN §5.4)

### page /usage

- File: `src/app/(app)/usage/page.tsx`. Gate today: `src/app/(app)/usage/page.tsx:251`.
- Does, when allowed: renders the admin's page: capture health, the budget, per-page timings, the Spotify call breakdown, the recently-played quota, the rows-read ledger.
- Calls (from the source): store `forUser`; via `captureHealthMessage`, `requirePageUser`, `tzOffsetMinutes`.
- `anon`: D — requirePageUser: no session → redirect('/login') before any read
- `rem`: A — the owner's session: the identity check allows OWNER_UID, Phase 1's one user (src/lib/identity.ts)
- `friendA`, `friendB`: D — requirePageUser refuses a uid that is not OWNER_UID; past it, /usage is the admin's (notFound() otherwise)
- `revoked`: D — requireUser: Phase 1's identity check knows one uid, OWNER_UID, so this cookie's uid is refused (the jwt callback signs it out) before any read
- `vercelCron`, `zenbookPinger`, `zenbookRecorder`, `cronjobOrg`: D — carries no session cookie; user entry points read only the cookie, so auth() is null and the Authorization header is never consulted
- `staleSecret`, `forged`: D — the JWE does not decrypt under the current AUTH_SECRET, so Auth.js answers no session (auth() null)
- `staleLogout`: D — the token row is gone, so the jwt callback sets session.error and requireUser refuses it, the pages' rule (PLAN §5.4)

### page /friends

- File: `src/app/(app)/friends/page.tsx`. Gate today: none (public).
- Does, when allowed: a constant placeholder; no data, no session read (prerendered).
- `anon`, `rem`, `friendA`, `friendB`, `revoked`, `vercelCron`, `zenbookPinger`, `zenbookRecorder`, `cronjobOrg`, `staleSecret`, `staleLogout`, `forged`: A — a constant with no data (page comment); reached through the (app) layout, which redirects a missing session

### layout (app)

- File: `src/app/(app)/layout.tsx`. Gate today: `src/app/(app)/layout.tsx:52`.
- Does, when allowed: renders the chrome with the session's name and image and the uid for the browser's storage names; not a gate for its pages (SECURITY.md).
- Calls (from the source): via `requirePageUser`.
- `anon`: D — requirePageUser: no session → redirect('/login')
- `rem`: A — the owner's session: the identity check allows OWNER_UID, Phase 1's one user (src/lib/identity.ts)
- `friendA`, `friendB`: I — requireUser: Phase 1's identity check knows one uid, OWNER_UID, so this cookie's uid is refused (the jwt callback signs it out) before any read
- `revoked`: D — requireUser: Phase 1's identity check knows one uid, OWNER_UID, so this cookie's uid is refused (the jwt callback signs it out) before any read
- `vercelCron`, `zenbookPinger`, `zenbookRecorder`, `cronjobOrg`: D — carries no session cookie; user entry points read only the cookie, so auth() is null and the Authorization header is never consulted
- `staleSecret`, `forged`: D — the JWE does not decrypt under the current AUTH_SECRET, so Auth.js answers no session (auth() null)
- `staleLogout`: D — the token row is gone, so the jwt callback sets session.error and requireUser refuses it, the pages' rule (PLAN §5.4)

### page /

- File: `src/app/page.tsx`. Gate today: none (public).
- Does, when allowed: redirects to /home.
- `anon`, `rem`, `friendA`, `friendB`, `revoked`, `vercelCron`, `zenbookPinger`, `zenbookRecorder`, `cronjobOrg`, `staleSecret`, `staleLogout`, `forged`: A — public: a redirect, no read

### page /login

- File: `src/app/(auth)/login/page.tsx`. Gate today: none (public).
- Does, when allowed: the sign-in button; a live session is sent on to /home.
- Calls (from the source): via `loginErrorMessage`.
- `anon`, `rem`, `friendA`, `friendB`, `revoked`, `vercelCron`, `zenbookPinger`, `zenbookRecorder`, `cronjobOrg`, `staleSecret`, `staleLogout`, `forged`: A — public: the sign-in page

### page /reconnect

- File: `src/app/(auth)/reconnect/page.tsx`. Gate today: none (public).
- Does, when allowed: what a dead Spotify grant means and the sign-in button; no session, no data.
- `anon`, `rem`, `friendA`, `friendB`, `revoked`, `vercelCron`, `zenbookPinger`, `zenbookRecorder`, `cronjobOrg`, `staleSecret`, `staleLogout`, `forged`: A — public: requirePageUser sends a dead grant here (decision 20 revised)

### page /signed-out

- File: `src/app/(auth)/signed-out/page.tsx`. Gate today: none (public).
- Does, when allowed: the page after Log out: says recording stopped and how to sign in again; no session, no data.
- `anon`, `rem`, `friendA`, `friendB`, `revoked`, `vercelCron`, `zenbookPinger`, `zenbookRecorder`, `cronjobOrg`, `staleSecret`, `staleLogout`, `forged`: A — public: static text shown after Log out (RULINGS Oct 15 1:33 PM)

### page /privacy

- File: `src/app/(legal)/privacy/page.tsx`. Gate today: none (public).
- Does, when allowed: the privacy policy; no session, no data.
- `anon`, `rem`, `friendA`, `friendB`, `revoked`, `vercelCron`, `zenbookPinger`, `zenbookRecorder`, `cronjobOrg`, `staleSecret`, `staleLogout`, `forged`: A — public by Spotify's terms §V (shown before sign-up)

### page /terms

- File: `src/app/(legal)/terms/page.tsx`. Gate today: none (public).
- Does, when allowed: the end-user terms; no session, no data.
- `anon`, `rem`, `friendA`, `friendB`, `revoked`, `vercelCron`, `zenbookPinger`, `zenbookRecorder`, `cronjobOrg`, `staleSecret`, `staleLogout`, `forged`: A — public by Spotify's terms §V (shown before sign-up)

### layout (legal)

- File: `src/app/(legal)/layout.tsx`. Gate today: none (public).
- Does, when allowed: the legal pages' frame; no session, no data.
- `anon`, `rem`, `friendA`, `friendB`, `revoked`, `vercelCron`, `zenbookPinger`, `zenbookRecorder`, `cronjobOrg`, `staleSecret`, `staleLogout`, `forged`: A — public

### layout (root)

- File: `src/app/layout.tsx`. Gate today: none (public).
- Does, when allowed: html, fonts, the host canonicalizer; no session, no data.
- `anon`, `rem`, `friendA`, `friendB`, `revoked`, `vercelCron`, `zenbookPinger`, `zenbookRecorder`, `cronjobOrg`, `staleSecret`, `staleLogout`, `forged`: A — public

### page /kbtest

- File: `src/app/kbtest/page.tsx`. Gate today: `src/app/kbtest/page.tsx:18`.
- Does, when allowed: a dev-only keyboard fixture over dummy rows.
- `anon`, `rem`, `friendA`, `friendB`, `revoked`, `vercelCron`, `zenbookPinger`, `zenbookRecorder`, `cronjobOrg`, `staleSecret`, `staleLogout`, `forged`: D — notFound() in production builds; dummy rows in dev

## 4. Findings: cells the code has no explicit rule for

- **F1. Any cookie signed with AUTH_SECRET is served as the owner.** Before Phase 1 (lane 12): the session never named its user (auth.ts's jwt callback read the one global token row for every cookie), so a friend's, a revoked friend's, or any other validly signed cookie reached Rem's store and Rem's Spotify grant on every user entry point. Then only the owner-only signIn callback (src/lib/owner.ts) and AUTH_SECRET's secrecy stood in front of it. Closed for Phase 1 in its turn (lane 12): every request's cookie passes the identity check (src/lib/identity.ts), which knows one uid, OWNER_UID; requireUser is the only source of a uid. Phase 2 adds status and session_epoch. Owner: P1: the uid on the session, its identity check and requireUser (lane 12); P2: status and session_epoch from the identity read (lane 15). (pinned by the red-team checks below)
- **F2. A session whose Spotify grant is gone still reads the whole library and history.** Before Phase 1 (lane 12): the two search routes, the six history actions, /api/metrics and /api/tasks/[id] checked only that a session existed (!!auth()). Once the token row was gone (Log out, or invalid_grant) the session carried `error` and every page refused it, but these kept serving Rem's data to it, including a cookie copied before Log out. PLAN §5.4 says requireUser applies the pages' rule to them; mu/phase1's gateFromSession allowed an errored session (canCallSpotify: false), which would have kept serving it. Closed in Phase 1's turn (lane 12): requireUser refuses a session whose grant is gone on every entry point (src/lib/session-gate.ts). Owner: P1 (lane 12): requireUser applying PLAN §5.4's rule; P4a (lane 19): Log out bumps session_epoch. (pinned by the red-team checks below)
- **F3. Log out does not end a cookie.** logout deletes the browser's cookie and the global token row, but the JWE stays valid for its 30 days, and GET /api/auth/session (and POST, Auth.js's session update) re-issues it with a fresh 30 days on every read. A copy left on a shared computer is refused only while the token row is absent: the next sign-in anywhere brings it back to full access. Owner: P1: auth_time's 30-day bound (lane 12); P4a: Log out bumps session_epoch (lane 19). (2 cells: GET /api/auth/session; POST /api/auth/session)
- **F4. logout runs with no session check.** Before Phase 1 (lane 12): the logout server action cleared the global Spotify token row in after() whoever posted it: no cookie, a forged or stale cookie, a friend. Anyone who could post the action stopped closed-app capture until Rem signed in again (the cron then answered 503 'no token'), and plays past Spotify's last 50 were lost. Closed in Phase 1's turn (lane 12): logout clears only the gated user's own token row; a refused caller gets only its cookie cleared. Owner: P1 (lane 12, item 6: every action onto requireActionUser, logout included). (pinned by the red-team checks below)
- **F5. /usage has no admin rule.** Before Phase 1 (lane 12): any session saw the operator's page: the rows-read ledger, per-page client timings and the Spotify call breakdown with raw paths. PLAN §6.2 layer 7 says both 'require is_admin' and 'for any user but the admin, aggregated'; lane 12's brief says admin-only, which this map takes. Closed in Phase 1's turn (lane 12): /usage is the admin's; anyone else gets notFound() after requirePageUser. Owner: P1 (lane 12, item 6). (pinned by the red-team checks below)
- **F6. Search payloads carry no user: ETags without a uid, bodies revalidated from the HTTP cache.** Before Phase 1 (lane 12): the library and history ETags were "lib-<shape>-<version>-<day>" with per-store counters that collided across users, the bodies were `private, max-age=0, must-revalidate` (kept in the HTTP cache after sign-out) and carried no `u`, and the cached reads behind them keyed on the version alone. Closed in Phase 1's turn (lane 12): both ETags carry the uid and the store epoch, the bodies are `private, no-store` with `u`, and every cached read goes through userCache (uid and epoch in the key). Owner: P1 (lane 12, items 3-4; PLAN §6.2 layers 4 and 6). (pinned by the red-team checks below)
- **F7. One cron check for every cron route, and CRON_SECRET_EXT about to join it.** Until the store split, /api/cron/sync ran the daily chores for any CRON_SECRET holder who sent x-vercel-cron; origin/main moved them to /api/cron/daily (75aea82), so that header opens nothing now (the red team pins it). What is left: three cron routes (daily, store-bench, usage-check) share cronAuthorized() in src/lib/cron-auth.ts, which admits CRON_SECRET alone; /api/cron/sync and /api/cron/health call cronCaller(), which also admits CRON_SECRET_EXT. Lane 07's brief takes mu/phase1's src/lib/cron-auth.ts byte for byte, a different file under the same name (cronCaller, no cronAuthorized): taken whole it removes the export four routes import; folded into cronAuthorized it opens /api/cron/daily, /api/cron/store-bench and /api/cron/usage-check to cron-job.org's secret, which PLAN §5.5 forbids (EXT opens /api/cron/sync and /api/cron/health only). Today the rule is explicit (EXT is unknown to cronAuthorized()); the cronjobOrg cells of those three routes are the tripwire. Owner: L07 (lane 07, done on mu/pinger: cronAuthorized stays CRON_SECRET-only, cronCaller beside it opens /api/cron/sync and, since dd50003a, /api/cron/health); P1 (lane 12's rebase meets the same add/add on cron-auth.ts). (3 cells: GET /api/cron/usage-check; GET /api/cron/daily; GET /api/cron/store-bench)
- **F8. /home reads Rem's store before its gate.** Before Phase 1 (lane 12): home/page.tsx ran getHomePayload, the cooldown and capture health in one Promise.all with auth(): an anonymous request paid three store reads before the redirect (nothing shipped; the cost landed on the shared store budget). Closed in Phase 1's turn (lane 12): Home's reads start after requirePageUser. Owner: P1 (lane 12, item 6: Home's first wave behind the gate). (pinned by the red-team checks below)
- **F9. Phase 1's claims are not checked: a cookie never expires by age.** Before Phase 1 (lane 12): auth_time was not read, so a 31-day-old sign-in was still a session as long as the cookie kept being renewed (F3). PLAN §5.4 bounds a session to 30 days from its sign-in. Closed by the identity check (mu/phase1): auth_time over 30 days refuses the cookie. Owner: P1 (lane 12: the identity check reads auth_time). (pinned by the red-team checks below)
- **F10. The cron's owner alarm and per-user outcome would go to cron-job.org.** Before Phase 1 (lane 12): /api/cron/sync answered its outcome (added counts, the 503 'no token' alarm) to whoever held a secret. PLAN §7.2 step 0: cron-job.org gets a bare {"ok":true}, since it keeps response bodies and disables a job after a run of failures. Closed on main: cron-job.org's call gets a bare {"ok":true} at once and the tick runs after the reply (src/app/api/cron/sync/route.ts:63-65). Owner: L07 (lane 07, item 2, done on mu/pinger: the owner alarm and the outcome answer the Zenbook's CRON_SECRET only, cron-job.org gets a bare {"ok":true}). (1 cells: GET /api/cron/sync)
- **F11. Background tasks have no owner.** Before Phase 1 (lane 12): /api/tasks/[id] answered any session the task's full record, result included; only the random id stood in the way. Closed by mu/phase1: tasks record their owner and getTaskFor answers another user's task as missing. Owner: P1 (mu/phase1 built getTaskFor; lane 12 carries it). (pinned by the red-team checks below)

## 5. Red team (`tests/isolation/authz-redteam.test.ts`)

Every friend cell in the matrix already passes Rem's own identifiers (his playlist id `rem-pl-1`, his task id, his history day), so another user's ids in every call are covered there. These checks take what the matrix does not reach:

- [holds] a friend sending Rem's library ETag gets no 304 onto Rem's body (P1: the uid in the ETag, the friend refused)
- [holds] both search ETags carry the uid (P1)
- [holds] search bodies are `private, no-store` and stamped with the uid as `u` (P1)
- [holds] every cached read behind the search payloads and Home keys on the user (P1: userCache)
- [holds] a friend's cookie with Rem's token expired refreshes nothing of Rem's (P1: the identity check first)
- [P4a] Rem's cookie copied before Log out works fully again once Rem signs in elsewhere (F3)
- [holds] a 31-day-old sign-in (auth_time) is refused (P1, F9)
- [holds] GET /api/auth/session re-issues a replayed cookie with a fresh expiry (F3)
- [holds] an expired cookie, a truncated one, garbage and an unsigned JWT are no session
- [holds] a session cookie, or Rem's Spotify token, presented as the cron bearer is refused
- [holds] a sign-in's callbackUrl to another origin lands on this origin
- [holds] a friend's completed sign-in leaves Rem's token row byte for byte
- [holds] every malformed or misplaced secret is refused
- [holds] an unset or empty CRON_SECRET matches nobody, not even an empty bearer
- [holds] x-vercel-cron opens nothing on /api/cron/sync: the chores run only on /api/cron/daily (F7, fixed by 75aea82)
- [holds] CRON_SECRET_EXT opens none of the daily, bench and usage routes, nor the chores by header (tripwire for lane 07, F7)
- [holds] cron-job.org's secret opens /api/cron/sync, and its reply is a bare {"ok":true} (F10, lane 07)
- [holds] the Zenbook pinger still gets the 503 owner alarm when no token is stored
- [holds] searchPlaysAction binds the query as data (an injection string matches nothing), and refuses an anonymous caller
- [P4a] dailyStatsAction accepts any width up to 100,000 days (PLAN §6.6)
- [holds] an anonymous /home sends no store statement before its redirect (P1, F8)
- [holds] every other gated page and route sends no statement for an anonymous caller

## 6. What waits on which phase

- **P4a**: 2 cells and 2 red-team checks.
  - GET /api/auth/session: staleLogout
  - POST /api/auth/session: staleLogout
  - red team: Rem's cookie copied before Log out works fully again once Rem signs in elsewhere (F3)
  - red team: dailyStatsAction accepts any width up to 100,000 days (PLAN §6.6)
