# ROADMAP.md

Backlog sourced from the prototype's `future.txt`, reprioritized for the rewrite. Update the
status boxes as items land.

Legend: `[x]` done · `[~]` partial / seam in place · `[ ]` not started

## Phase 0 — foundation (this rewrite)

- [x] Next.js 16 + TS + Tailwind v4 + shadcn scaffold
- [x] Auth.js Spotify login with centralized token refresh (fixes the repeated
      `_ensure_token()` smell from `future.txt` low-priority item)
- [x] Typed Spotify service layer with pagination + 429/Retry-After handling
- [x] Pure domain logic (dedupe/merge/clean/compare) — unit-testable
- [x] Header tabs: **Home**, **Playlists** (management), **Friends** (docs/FRIENDS.md, branch feat/friends)
      — from `future.txt` "User behavior: tabs in header"
- [x] Background-task registry + progress polling seam (for clean playlist)

## Phase 1 — core playlist tools (ported)

- [x] List playlists + lazy-load detail (addresses "loads slowly because it loads all
      playlists" — detail tracks load on the playlist page, not up front)
- [x] Merge playlists
- [x] Clean playlist (background task with live counter)
- [x] Find duplicates
- [ ] Remove songs → new playlist — backend was never wired to UI; removed as dead code
      in the cleanup pass (restore from git history if/when a UI is built)
- [ ] Liked songs → mirror playlist — built, then removed on request in `cec79c2`; the restore kit is
      `docs/archive/sync-liked.md` (the Liked Songs index that Clean reads stays).
- [x] Save queue — `GET /v1/me/player/queue` answers 403 for many apps, so it walks the
      queue by skipping tracks, as the prototype did (FEATURES §5, `saveQueue` in service.ts)
- [x] Pick up where you left off — "Resume" pill picks a playlist and starts it on the
      active device at the song after where you left off. The leave-off point is scoped to
      your most recent listening session (via `playedTracksInContext` timestamps), then the
      end of the in-order run within it holding the most recent play (a gap of up to 10
      positions stays one run), or, when that run is a single song, the end of the longest
      run — so an older/deeper session can't push you past where you actually stopped,
      while a stray tap is still ignored unless every run in the session is a single song
      (then the newest play wins). Plays map to
      playlist positions by id, then by `(name, artist)`, so Spotify's relinked/duplicate ids
      still count (see GOTCHAS § Spotify Web API). `home/dock.tsx`, `resumePlaylistAction`.
- [x] Right-click a track in a playlist → Remove from playlist / Save to Liked / Add to
      queue / Share (copy link) / Listen on Spotify (opens the song on open.spotify.com in a new tab). `track-context-menu.tsx`, wired in `track-list.tsx`.

## Phase 2 — high priority (`future.txt`)

- [ ] **Compare another user's playlist** — real song diff (saved vs unsaved), savable.
      (Prototype only displayed; this also lets you save the diff.) Not built:
      `compareUser`, which nothing called, was removed in lane 72780 with the `/users/{id}` endpoints it read.
- [x] **Logout UX fix** — the prototype's logout button was unreachable (hover gap). Our
      header dropdown has a small `sideOffset` (no gap) and logout is a form-submit menu
      item, so the hover→click path stays connected. Uses Auth.js `signOut`.
- [~] **Persistent song store** — libSQL/Turso (file: fallback in dev) via
      `src/lib/db.ts`. DONE: listen history synced from `/me/player/recently-played`
      (`tracks`/`plays`/`contexts` tables), the listen-history view on the home page (per-day
      cards + searchable log with play counts, last-played, album art, duration, resolved
      "From" playlist names). Background sync runs in-app every 2 min while open (`/api/sync`;
      2 min is the budget's normal mode and the tab must be visible: every 5 min in economy,
      and in freeze the tab's call harvests nothing and only the cron tick captures,
      lib/budget/modes.ts), plus two external pingers (the Zenbook's 2-min timer, and a
      cron-job.org job every 2 min so capture survives a Zenbook outage) as the app-closed
      trigger with a daily Vercel Cron as backstop (all → `/api/cron/sync`); no manual sync
      button. The cadence is deliberate: `recently-played` only returns the last 50 plays, so
      polling must outrun a heavy listener. Home's search island covers title/artist search
      over the whole history. ("Where saved" — which playlists contain a song — was the Find
      panel, deleted in `b96a2ff` with its `/api/find*` routes following in `045d4a1`; a search
      result's expansion on Home now lists the playlists the song is in, from the library
      payload: FEATURES "Library search".)
      [Dec 18, 2026: multi-user PLAN's P2 (stored listened time per play, the all-time totals
      kept as an accumulator) and P3 (the history loaded as monthly segments, days built one at a
      time, 50 search rows painted at a time) are built on local `main`, not deployed. The
      production deploy, the 122-play replay and P2's fill are Rem's steps (PLAN §11.3).
      Not built: P4 (the Home payload patched in place, the whole-history strip from segments),
      newest-first loading and yearly segments, the visit-start delta and the prefix filter.]

## Phase 3 — user behavior (`future.txt`)

- [~] **Premium gate at login**, not per-action. Login is to store `product`, and playback
      features (save queue) gate on it. (The `user-read-private` scope is requested and `me()` in
      resources.ts returns `product`, but sign-in neither reads nor stores it and nothing gates
      on it yet.)
- [ ] **Tasks survive refresh** — clean-playlist progress persists across reloads. The task
      registry interface is the swap point (move from in-memory Map to Redis/DB).
- [x] **Friends, queue a song and compare** (branch feat/friends, Dec 22, 2026; docs/FRIENDS.md,
      not deployed): a mutual link by code, number and accept; compare libraries and playlists
      with a linked friend and save a difference as a playlist; queue a song for a friend, held
      in the app database until their own tick step sees a player; Do not disturb. The two items
      below are what it builds. The BLOCKER below does not apply to it: each person's data is read
      from their own store with their own token (FRIENDS.md §1).
- [ ] **Friends** — let them queue songs for you; the song is held server-side and
      delivered to your Spotify queue when you next have an active device (works even
      if you're offline when they send it). DND toggle to block modifications.
      ("See what a friend is playing" is dropped — Spotify already shows that.)
      Needs a backend social model + the persistent store.
- [ ] **Playlist subtracter** — pick your playlist and a friend's; show the set diff
      (unique to you / unique to them / shared) at a glance. Was to be built on `compareUser` (removed, lane 72780).

> **BLOCKER for all "friend" features (subtracter, friend queue, compare):** the Spotify
> app is in **development mode** (the Personal tier since Dec 8, 2026), so reading any other user's data returns **403** (even the
> official `spotify` account). The user must add each friend to the app's allowlist in the
> Spotify dashboard → User Management (the owner plus up to five others), or move the app to the
> Business tier (formerly extended quota: any registered business can apply, and it needs KYB
> verification and Spotify's approval of the integration, with no 250K MAU minimum). Not fixable in code. See `docs/GOTCHAS.md`.
> Spotify's December 2026 changelog says `GET /playlists/{id}/items` reads accessible user-owned
> playlists without ownership or collaboration, "subject to playlist visibility and authorization".
> The 403 above predates it; a live re-probe of a friend's public playlist has not run (QUEUE,
> "Spotify Dec 8, 2026 tiers").

## Phase 4 — nice to have / unlikely (`future.txt`)

- [ ] **AI playlist** — send playlist track titles to an LLM with formatting rules, get an
      organized playlist back, preview + confirm/retry-with-instructions, then create.
      (Natural fit for the Claude API; see `claude-api` skill.)
      **Dropped:** no AI features in Lazy Boy (Rem, Dec 13, 2026). Sending track titles to a
      model would also ingest Spotify Content into an AI model, which Spotify's Developer
      Policy bans (RULINGS.md, Oct 15, 6:21 PM). The Describe a playlist feature built Dec 10-12 was removed on Dec 13.
- [x] **Playlist subtracter "visualizer"** — done for your *own* playlists as the Subtract
      quick action (FEATURES §10): base − others, unique/shared split, save the unique set as
      a new playlist (stripping the shared songs in place went with the old panel in
      `b96a2ff`). The friend-vs-you variant stays blocked above.
- [ ] **Visual merge-sort ranking** — rank songs by preference via pairwise comparisons.
- [ ] **Synced jam over different wifi** — shared live queue across users (depends on Spotify
      queue API improving; explicitly "future, unlikely").

## Known issues to keep in mind (`future.txt` "issues along the way")

- Mysterious rate limits / immediate 429s → handled centrally in `client.ts`; keep all calls
  going through it and keep writes batched.
- Queue read near ~95 items errored in the prototype's skip-walk approach → still open: Save
  Queue (`service.ts` `saveQueue`) is still the mute-and-skip walk, not a direct queue read.
- Can't mute volume on phone (403 `Cannot control device volume`) → still applies, for the
  same reason.

---

**Related:** [ARCHITECTURE](ARCHITECTURE.md) (current design; the Phase-3 task-durability seam)
· [FEATURES](FEATURES.md) (shipped behavior) · [SECURITY](SECURITY.md) (the multi-user
prerequisites) · [GOTCHAS](GOTCHAS.md).
