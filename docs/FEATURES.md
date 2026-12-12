# FEATURES.md — ported features & algorithms

Specifications for every feature, ported from the Flask/Django + `PlaylistManager.py`
prototype. This is the source of truth for behavior; implementation lives in
`src/lib/spotify/domain.ts` (pure logic) and the feature routes/actions.

## Track identity & dedupe key

Throughout the app a track is normalized to:

```ts
type Track = { id: string; artist: string; title: string; uri: string }
```

- `artist` = the **first/primary** artist's name.
- The **dedupe key** is `(artist, title)` (NOT the Spotify id) — this is how the prototype
  treats "the same song" across different releases/albums. Two tracks with the same primary
  artist + title are considered duplicates even if their ids differ.
- Episodes, local files, and tracks with no id are excluded when reading.
- Known limitation (carried over): remixes/acoustic/live versions share a title → treated as
  the same song. Same title by different primary artists → treated as different. Good enough;
  do not "fix" without a request.

## Implemented features

### 1. List playlists
The Playlists page lists the user's playlists from the store (filled by the library sync from
`GET /v1/me/playlists`, paged 50 at a time), in Spotify's own library order ("Recents"), with
Name and Songs sorts and a name filter.

### 2. View playlist
Show a playlist's tracks with album art, title, artists. Tracks come from the store when the
playlist is cached; otherwise `GET /v1/playlists/{id}` + paginate `GET /v1/playlists/{id}/items`
(the old `/tracks` path answers 403; GOTCHAS → Spotify Web API).

### 3. Merge playlists  →  `mergePlaylists(sources)`
Create one new private playlist from N sources, concatenated **in order**, with duplicates
removed by `(artist, title)`. First occurrence wins. New playlist name = `"A + B + C"`,
cut to its first 100 characters (the create's clamp); the toast and /playlists show that cut name,
the one Spotify stores.
A second Merge of the same playlists while one runs (another click, tab or device) answers `A merge of these playlists is already running.` before any Spotify call (`withActionLock` in actions.ts, finding 7898-2).
Reference: `PlaylistManager.merge_playlists`.

### 4. Clean playlist  →  `startCleanAction` (`cleanPhase1` + `reconcileClean`, src/lib/clean/run.ts)  [LONG-RUNNING]
Create `"Cleaned: {name}"` containing the target's tracks **minus any track already saved
elsewhere** in the user's library (Liked Songs + every other playlist you own; followed playlists do not count).
- "Already saved" = `(artist, title)` present in the union of the rest of the library.
- **Other `Cleaned: …` playlists count as library** — they're real playlists you listen to,
  so a song kept in an earlier clean is purged from later ones (first clean wins, so the
  same song never lives in two cleaned playlists). The one carve-out is the target's *own*
  output `Cleaned: {name}`, which is excluded because it holds exactly the songs this clean
  keeps (counting it would make the reconcile pass empty the playlist). Backups
  (`Dupes removed from: …`) are discard piles and never count. See `db.getLibraryTracks`.
- Removed tracks can optionally be backed up to `"Dupes removed from: {name}"`.
- Phase 1 runs inside the action against the synced library index (instant on a warm index;
  a never-synced store is scanned first) and creates the playlists. Phase 2 runs as a
  background task (`src/lib/tasks/`): it rescans the library and the target from Spotify and
  reconciles the cleaned playlist and its backup to the fresh result. The client shows a
  "Tidying up…" pill while it runs and speaks only if the reconcile changed something
  (`CleanProgressWatcher`).
- When nothing would be removed and the target holds no song twice, no playlist is created and
  Phase 2 does not run; the action answers that the playlist is unique (`unique: true`, run.ts).
Reference: `PlaylistManager.clean_out_playlist`.

### 5. Save queue  →  `saveQueue()`  [PLAYBACK, PREMIUM]
Persist the user's current playback queue to a new playlist named `"Saved queue — <date, time>"`, one per save. Spotify's
`GET /v1/me/player/queue` answers 403 for many apps, so we walk the queue by skipping tracks, as
the prototype did: mute (when the device allows it), queue a sentinel track and then the current
track, skip forward collecting each song until the sentinel is followed by the re-queued current
track, then restore the position and volume (`saveQueue` in service.ts). Walks at most 106 queue
entries (the loop runs while its step count is at most `MAX + 5`, `MAX` = 100), so a save holds up
to 106 songs; a longer queue is cut there. Requires an active device and Premium. Reference: `PlaylistManager.save_queue`.
Podcast episodes and local files in the queue are skipped over and not saved; the walk carries
on to the end of the queue (finding 7909-1, lane 8315).
A second Save queue while one walks answers `Save queue is already running.`: one account has one device queue (finding 7898-2).

### 7. Compare another user's playlists  →  `Service.compareUser(userId)`  [HIGH PRIORITY]
Not wired to the UI: `Service.compareUser` exists and is unit-shaped, but no page or action calls
it; the Friends page lists "Compare libraries" as coming. Spotify's development mode answers 403
for another user's data (ROADMAP's BLOCKER note).
Given another user's public profile, for each of their playlists split tracks into:
- **Unsaved** — `(artist, title)` not in my library.
- **Saved** — already in my library.
Lets me save the "unsaved" set as a new playlist (song diff). Read-only on their account.
Reference: prototype's compare/unique/similar views + `load_playlist_from_profile`.

### 8. Find duplicates  →  `duplicatePositions(tracks)`
The playlist page badges every copy after the first of a song whose `(artist, title)` repeats in
that playlist; removing a badged row removes that one copy (`removeFromPlaylistAction`,
`reinsertPositions`).
Reference: `check_playlist_for_duplicates`.

### 10. Subtract playlists  →  `subtractPreviewAction(base, others)`
Set difference between the user's own playlists, as a quick action. Pick a **base**
playlist and one or more playlists to subtract; the base's tracks split into:
- **Unique** — `(artist, title)` in no subtracted playlist (`subtract`).
- **Shared** — also present in a subtracted playlist (`intersect`), each tagged with the
  first subtracted playlist that contains it.
From the preview: save the unique set as a new playlist named `"A minus B + C"`, cut to its first 100 characters (the create's clamp)
(`createFromUris`). Reads the synced index — instant, and as fresh as the last library
sync, like Clean's phase 1 — and reads a pick the sync never cached (a followed playlist) live
from Spotify, where another account's playlist shows `FORBIDDEN_PLAYLIST` in development mode.
The preview is computed once, when Subtract is pressed, and the result replaces the picker in the
same sheet; the rows and Clear are held while it runs, so the answer and the saved name carry the
picks it was asked for (finding 70405-1).
A second save of the same diff while one runs answers `A save of this comparison is already running.` (`saveCompareDiffAction`, finding 7898-2).

### Removed: Liked songs as playlist; Remove songs → new playlist
These were sections 6 and 9 (finding 70491-8). The Liked Songs mirror was built and removed on
request in `cec79c2` (restore kit: `docs/archive/sync-liked.md`; the Liked Songs index Clean
reads stays). Remove-songs-to-a-new-playlist was never wired to a UI and was deleted as dead code
(ROADMAP Phase 1). Removing one track in place is the track menu's Remove from playlist
(`removeFromPlaylistAction`).

## Listen-history quick actions (added after the port)

These aren't from the prototype; they're built on the local listen-history store (`db.ts`).
Stats/sync internals live in [ARCHITECTURE](ARCHITECTURE.md) and [GOTCHAS](GOTCHAS.md).

### Library search  →  the two search payloads + `SearchIsland`
The bottom search pill on Home searches your **library** — every song in a playlist, in Liked
Songs, or in the listen history — by title in Songs mode, by artist in Artists mode (the
songs/artists switch); Artists mode folds every song by a matching artist into one row. DB-only — it never calls Spotify, and album art is
the URL already stored on the track row, so typing can't cost API calls or hit a rate limit.

**Matching runs in the browser, over two payloads** (db.ts, "The client-side search payloads"),
both fetched once on idle after Home mounts and filtered in memory, so a keystroke costs no
network. It used to run `LIKE '%q%'` over the whole history per keystroke — 1,904 ms median
against the primary.
- `/api/search/library` — every track in a playlist or in Liked Songs as
  `[name, artist, image, album, playlists]` (13,464 songs, 577 KB gzipped). This is the half
  that makes a never-played song findable. It changes only when a playlist does, so a repeat
  visit revalidates it in a 304 with no body.
- `/api/search/history` — every played song plus every individual play as
  `[track, minute, source]` (2,959 songs, 7,050 plays, 168 KB gzipped); a catalog (backfill)
  play carries a fourth slot, `1`, which an unscoped search ignores and Home's day lists skip, as
  does a search scoped to a picked day (its per-day count). Its version is the
  slow marker (`slow_seq_pub`, write_seq published at most every 10 minutes), so it is
  re-fetched after listening, and a new play reaches the payload up to 10 minutes late.

The two are merged on the song's **identity**, `lower(artist) + lower(name)`, not on the track
id: Spotify hands the same song a different id in a playlist than in recently-played, so an id
join reports 338 of this store's played-and-in-a-playlist songs as never played
(`bench-reads.mjs search` counts it, and checks the client's verdict against SQL's).

Because the counts, times, playlists and per-play list all ride in the payloads, **a result row
is complete in the frame it appears** — nothing fills in behind it, and expanding a row costs no
request. A row that has never been played says so where its last-played time would be, and
expands to the playlists it sits in; a played row expands to every play, with the exact time and
**where it was played from** (the same per-play `source` the day table's From column shows —
`sourceExpr` in `db.ts`: the resolved playlist/album name, the context type when the name never
resolved, blank when the song is no longer in the playlist it was credited to). Results are
ranked exact title → prefix → substring, played before never-played, and capped at 400 with the
dropped count shown under the list.
While the payloads are still loading (or if both failed) `searchPlaysAction` answers instead, so
the box is never dead — it just answers over the history alone.

(The older **Find** panel — "which playlists contain this song" — was deleted in `b96a2ff`, and its
`/api/find*` routes and FTS5 trigram index in `045d4a1`. The library payload answers the same question
inside a search result's expansion, without an index to maintain.)

### Resume  →  `resumePlaylistAction`  [PLAYBACK, PREMIUM]
"Pick up where you left off" in a playlist, assuming in-order (non-shuffled) listening:
- Scope the playlist's plays to the **most recent session** (a >3 h gap starts a new session),
  so an older, deeper run can't push the resume point past where you actually stopped.
- Within that session, group the played positions into runs (a gap of up to 10 positions stays
  one run) and take the end of the run holding the most recent play, so a deliberate jump of two
  or more songs wins; when that run is a single song (one stray tap), take the end of the longest
  run instead. When every run in the session is a single song, the newest play wins.
- Resume at the next track; if the run already reached the end, start from the top.
- Match plays to playlist positions by id, then fall back to **`(name, artist)`** — Spotify
  hands the same song different ids in a playlist vs. recently-played (see [GOTCHAS → Spotify
  Web API](GOTCHAS.md)), and an id-only match would drop those plays and resume too early. This
  is the same `(artist, title)` identity the dedupe/clean features use.

### Describe a playlist  →  `POST /api/playlists/describe` + `createDescribedPlaylistAction`
The user types what they want ("songs I played most in October that aren't in Gym", "liked songs
over 6 minutes I haven't played this year") in the Describe sheet on the Playlists page. A model
(Anthropic's Messages API, `src/lib/ai/anthropic.ts`, the only file that names it) turns ONLY
those words into a rule; the server validates the rule and runs it as ordinary reads over the
user's own store; the user sees the rule restated in plain words, the matching count and the
first 20 rows, then presses **Create playlist** (name editable, defaulting to their own words) or
edits the text and previews again. Built as the compliant replacement for the roadmap's original
AI playlist (ROADMAP Phase 4), which would have sent track titles to a model.

- **What the model sees:** a static system prompt (`src/lib/ai/prompt.ts`: the rule's fields,
  examples with invented names, today's date in the user's zone) and the typed text. No
  playlist, track, artist or album name, count or id from the store or Spotify; Spotify's
  Developer Policy bans putting Spotify Content into an AI model. It gets no conversation, no
  memory and no tool it can act through: one forced tool call, `playlist_rule`, parsed as a
  candidate.
- **The rule** (`src/lib/ai/rule.ts`): a source (Liked Songs, one named playlist, the whole
  library, or the listening history), up to 8 filters (title/artist/album text; length; play
  count, optionally in a date window and from a named "From" context; first played; last played;
  in or not in a named playlist; in or not in Liked Songs), a sort and a limit (1-500, default
  100). `validateRule` refuses unknown fields, operators and types, out-of-range numbers,
  impossible dates and any name not in the user's own words. A request for something the store
  does not hold (energy, tempo, genre, popularity, release year...) comes back `unsupported` and
  the sheet says so in words written by code; nothing runs.
- **The executor** (`src/lib/ai/describe-run.ts`): fixed reads with bound parameters, chosen by
  the rule: the playlist grid to resolve a playlist name (`fuzzyFilter`, han-folded; an
  ambiguous or unknown name is a plain error), the named playlist's cached tracks, Liked Songs,
  the two cached search payloads for the whole library and for every play, and an identity probe
  for a uri or a length a payload lacks; when the probe finds no uri for a picked song (a track
  re-tagged after its cached payload was built), the rule runs once more over the payloads it
  reads, read fresh, and a picked song still without a uri leaves the count and the rows. Songs match across sources on `(artist, title)`.
  Skipped and catalog plays never count. A length filter over more than 2,000 songs of unknown
  length is refused (the probe would cost ~2 rows a song); narrow it to a playlist, Liked Songs
  or the history first. Charged on /usage as `describe_playlist` (`describePlaylistRows`); a
  payload it reads uncached (a cold cache, or the fresh rerun after a probe miss) is charged as
  `library_payload` / `history_payload`, like any other rebuild of that payload.
- **Nothing touches Spotify before Create.** Create is `createFromUris` (createPlaylist + adds in
  batches of 100) with the preview's uris (≤ 500, `spotify:track:` only), behind
  `requireActionUser` and a per-name action lock, like Subtract's save.
- **Off unless configured:** without `ANTHROPIC_API_KEY` the Describe button is not rendered and
  the route answers 503; in freeze mode both are off too.
- **Bounded spend:** 20 model calls a user a UTC day (`DESCRIBE_DAILY_CAP`, an atomic count in
  `meta.ai_describe_calls`; the 21st answers 429 without a call), `max_tokens` 600, a 15 s
  timeout, one retry on 429 or 5xx. The route is metered like every gated route.
- **Nothing kept:** neither the typed text nor the model's answer is stored; the day's count is
  the only write.

## Pure domain functions (src/lib/spotify/domain.ts)

All operate on `Track[]` and return `Track[]` / ids — no I/O:

- `dedupeByKey(tracks)` — keep first occurrence per `(artist, title)`.
- `mergeUnique(lists)` — concat in order, then `dedupeByKey`.
- `subtract(tracks, others)` — `tracks`, deduped by key, minus every key in `others`.
- `intersect(tracks, others)` — `tracks`, deduped by key, keeping only keys in `others`.
- `findDuplicates(tracks)` — every track after the first that shares a key with an earlier one.
- `duplicatePositions(tracks)` — the positions of those later copies (the playlist page's badges).
- `reinsertPositions(uris, uri, position)` — where the other copies of a uri go back after
  Spotify's DELETE removed them all.
- `keyOf(track)` — `` `${a.length}:${a}\x00${title.toLowerCase()}` `` with
  `a = artist.toLowerCase()`; the length prefix keeps the key injective.

Keeping these pure makes the whole app testable without hitting Spotify.

## Rate limiting (must respect)

The prototype hit "mysterious rate limits". The client layer (`src/lib/spotify/client.ts`)
handles 429 by reading the `Retry-After` header and backing off; `resources.ts` batches writes
(add, replace and remove items) in chunks of 100. Don't issue unbatched bulk calls.

---

**Related:** [ARCHITECTURE](ARCHITECTURE.md) (where these algorithms sit in the layering) ·
[CONVENTIONS](CONVENTIONS.md) (the dedupe key) · [GOTCHAS → Spotify Web API](GOTCHAS.md)
(endpoint changes these specs depend on) · [ROADMAP](ROADMAP.md).
