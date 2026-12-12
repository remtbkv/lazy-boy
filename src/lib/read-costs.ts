// The MODELED rows-read cost of every named read path, in one place.
//
// Why this file exists: Turso billed rows SCANNED and reported one counter per organization.
// That counter cannot say which read path spent it, which is how August 2026 reached 86% of
// the 500M monthly cap before anything was attributed (docs/READ_QUOTA.md). The ledger
// (`usage_ledger`, src/lib/db.ts) closes that gap by having each path record what it models
// itself to cost as it runs, and /api/cron/usage-check diffs a day's ledger against the
// platform counter — so the UNEXPLAINED part of the burn is a number on /usage instead of a
// surprise on a dashboard.
//
// The store moved to self-hosted sqld on 2026-08-08 and metered nothing, so nobody billed these
// rows until 2026-10-16, when the app's data moved to Turso `lazyboy` and its rows are counted
// against the quota again (docs/READ_QUOTA.md, "Status, 2026-10-16"). The model stayed through
// those months because rows scanned is still what a read COSTS: this is the instrument that
// names the path behind a regression, and the reconciliation against Turso's counter was the
// half that went dormant, not the accounting. The reconciliation is wired again, and records
// `_platform_error` until its parser matches the usage endpoint (READ_QUOTA, "The reconciliation").
// [Dec 12, 2026: the parser fix landed on local main as 2b65faef (lane 70563, Dec 11) and reads the captured body (tests/usage-check-parse.test.ts); that landing did not deploy it.]
//
// EVERY FIGURE HERE IS A MODEL, not a measurement of the call that just ran. Each one states
// what it was calibrated against and when. Two consequences, stated rather than buried:
//   • The linear terms drift as the store grows. They take the size as a parameter for
//     exactly that reason; the defaults are the calibration store, not a constant of nature.
//   • A path whose SQL or query plan changes silently invalidates its constant here. Nothing
//     detects that locally — the reconciliation residual is what catches it, as a widening
//     gap against the platform counter.
//
// Deliberately dependency-free: scripts/test-ledger.mjs imports this file directly (Node 24
// strips the types), so the math the tests exercise is the math that ships. Keep it that way
// — no `import`, no `server-only`, no path aliases.

// ── Calibration ─────────────────────────────────────────────────────────────────────────
/** The store every figure below was calibrated against: docs/READ_QUOTA.md "State when this
 *  was written", 2026-08-06 — 7,194 plays (6,951 of them carrying a playback context),
 *  15,019 tracks, 15,327 playlist_tracks rows, 180 playlists. Used as the fallback size when
 *  a caller cannot cheaply learn the current one; a modeled cost must never block on a scan
 *  to find out how big the table is. */
export const CALIBRATION = {
  plays: 7_194,
  contextedPlays: 6_951,
  tracks: 15_019,
  libraryMembers: 15_327,
  playlists: 180,
} as const;

/** Plays land at roughly this rate, from the same reading (67 days of history, ~90 rows on a
 *  typical day). Only used as the default window size for the day-scoped reads. */
export const TYPICAL_PLAYS_PER_DAY = 90;

/** A read that walks a table and probes a second one per row bills both: the scan row and
 *  the index probe. Turso counts index entries the same way it counts table rows, which is
 *  the single biggest unknown in this model (docs/READ_QUOTA.md calls it "the index-entry
 *  calibration unknown" — the pre-fix model came in ~1.4× low against the real counter). */
const SCAN_PLUS_PROBE = 2;

// ── The sync path ───────────────────────────────────────────────────────────────────────

/** One sync call that lands nothing — the steady-state cron tick, the open tab's poll, and
 *  the on-load POST when the debounce lets it through.
 *
 *  MEASURED, not modeled: 159 rows, from the 15-second counter-vs-tick timeline run against
 *  the live counter on 2026-08-07 11:50 AM–12:00 PM ET (docs/READ_QUOTA.md's "Measurement
 *  outcomes", a section 241f276 removed: `git show 241f276^:docs/READ_QUOTA.md`; the 159 is
 *  also quoted in docs/quota-forensic/BRIDGE.md). Its parts — `unseenContexts` over ≤50 indexed URIs, `recordPlays`' cached-
 *  tracks and existing-plays probes (~120), a handful of single-key meta reads — sum to the
 *  same order, but the 159 is the observed figure and stays the constant. Pre-fix this same
 *  call was ~14.25K. */
export const STEADY_SYNC_TICK_ROWS = 159;

/** `recomputeOrphanFlags({newOnly})` after a landing tick. The partial index
 *  `idx_plays_orphan_null` holds only unverdicted rows, so the scan is the incoming batch,
 *  which Spotify caps at 50. Modeled from the plan (docs/READ_QUOTA.md fix 2), not measured
 *  on its own. */
export const ORPHAN_NEW_ONLY_ROWS = 50;

/** `recomputeAllTimeStats` → `orderedRealPlays`: an ordered full scan of `plays` with a
 *  `tracks` probe per row. ~14.4K at the calibration store — the figure the sibling sweep
 *  names. Grows linearly with history, which is why it is throttled to once per 10 minutes
 *  and why the queued lever is an incremental accumulator. Charged inside the read, as
 *  `alltime_recompute`, by every caller that runs it (finding 70146-6, lane 70200): the
 *  landed sync tick, the daily heal, a duration arrival, the library sync, a cold card. */
export function allTimeRecomputeRows(plays: number = CALIBRATION.plays): number {
  return SCAN_PLUS_PROBE * plays;
}

/** One sync call that lands at least one play: the steady cost and the bounded orphan
 *  recompute. The all-time recompute such a tick may run is charged by its own read, under
 *  `alltime_recompute`, only when its gate opens (lane 70200). With it, ~14.6K modeled at
 *  the calibration store against ~14.8K measured for a landed-play tick on 2026-08-07 — the
 *  closest agreement in this file.
 *
 *  Removed with the recompute term (lane 70200): the KNOWN BIAS note that consecutive landed
 *  ticks inside one 10-minute gate window were each charged the full recompute when only the
 *  first paid it. The sync route could not see whether the gate opened; the read itself can. */
export function landedSyncTickRows(): number {
  return STEADY_SYNC_TICK_ROWS + ORPHAN_NEW_ONLY_ROWS;
}

/** `refreshHistoryAction`'s own reads on top of the sync call it makes: the
 *  `searchHistory("", 1)` head check (one indexed row) and, when the client's index is
 *  behind or holds the newest minute (the boundary minute is inclusive, T2.5), up to 50 more delta rows (and, only when those 50 do not reach back to the
 *  client's held minute, one read of up to 1,000: a hidden tab's catch-up, 8026-4). The strip / day / all-time reads it also
 *  triggers are ledgered under their OWN readers, so they are deliberately not counted here
 *  — including them would double-count them.
 *
 *  No constant: the action charges these reads the rows they returned, counted at the call
 *  site once they settle (history-actions.ts). The flat 5 this replaced under-charged the
 *  steady state, where the inclusive boundary minute runs the 50-row read on every refresh
 *  (finding 70146-7, lane 70199). Rows returned is a lower bound on what the store bills:
 *  the 50-row read's plan visited 171 rows on lane 70146's fixture. */

/** The once-a-day full context pass, `unresolvedContextUris()`: a full `plays` scan plus a
 *  `contexts` probe for every play that has a context. 7,194 + 6,951 ≈ 14.1K at calibration
 *  — the sibling sweep's figure for the pre-fix per-call cost, which now runs once daily. */
export function contextsFullPassRows(
  plays: number = CALIBRATION.plays,
  contextedPlays: number = CALIBRATION.contextedPlays,
): number {
  return plays + contextedPlays;
}

/** The daily pass's own `SELECT COUNT(*), COUNT(context_uri) FROM plays` (lane 70198): the
 *  row count every linear term in this file is sized by, taken once a day instead of read off
 *  the all-time totals, which leave out skipped and backfill rows every scan still reads.
 *  Modeled as one row per plays row, the upper bound: whether Turso bills a COUNT per row was
 *  not measured. Charged with the pass, under `contexts_full_pass`. */
export function playsRowCountRows(plays: number = CALIBRATION.plays): number {
  return plays;
}

// ── The derived payloads and lists ──────────────────────────────────────────────────────

/** `readHistoryIndex` — the browser search payload's history half. A full `plays` scan with
 *  a `tracks` join and a `contexts` join, ≈3 billed rows per play: ~21.6K at calibration
 *  (sibling sweep). Runs once per slow-marker change, not once per play. The scan reads every
 *  plays row and the two probes run only for the `returned` rows its NOT_SKIPPED filter keeps:
 *  1,000 + 2 × 700 = 2,400 on a 1,000-row store with 300 skips, as its plan reads (lane 70146's
 *  measurement); `returned` defaults to every row, the ≈3 per play above. */
export function historyPayloadRebuildRows(
  plays: number = CALIBRATION.plays,
  returned: number = plays,
): number {
  return plays + 2 * returned;
}

/** `readAllTimePlays` — the all-time list. A full scan plus the per-track `source` subquery,
 *  ≈3.5 billed rows per play: ~25K at calibration (sibling sweep). Also slow-marker keyed. */
export function allTimeListRebuildRows(plays: number = CALIBRATION.plays): number {
  return 3.5 * plays;
}

/** `readLibraryIndex` — the search payload's library half. Driven from `playlist_tracks`
 *  (one seek per membership) with a `tracks` probe each, plus the saved-tracks and playlist
 *  lists: ~30K at calibration (sibling sweep) for the membership walk. On top of it, the
 *  saved-tracks walk with a `tracks` probe per Liked Song and one row per playlist in the list
 *  (180 at calibration; the Aug 6 reading did not count saved_tracks). The caller passes the
 *  three row counts it read, so there is no calibration default (finding 70146-2). Keyed on
 *  `library_seq`, which has moved five times in the store's life. */
export function libraryPayloadRebuildRows(members: number, saved: number, playlists: number): number {
  return SCAN_PLUS_PROBE * (members + saved) + playlists;
}

/** `recomputeUniqueSongCount` — DISTINCT (artist, title) over `playlist_tracks` joined to
 *  `tracks`: ~30K at calibration (sibling sweep). Only runs when a library sync actually
 *  changed something. Its caller passes the store's membership count, which the same
 *  statement returns (finding 70146-3); the default is the calibration store. */
export function uniqueSongCountRows(members: number = CALIBRATION.libraryMembers): number {
  return SCAN_PLUS_PROBE * members;
}

/** `getLibraryTracks` — the Clean's library read, run twice per Clean: Liked Songs with a
 *  `tracks` probe each, UNION every membership row with a `tracks` and a `playlists` probe
 *  (the owner and name filters run after the probes, so every membership is read). Lane
 *  70146's fixture plan: 150 + 150 + 3 × 500 = 1,800. `members` is the membership count the
 *  last `recomputeUniqueSongCount` scanned; `saved` is passed the rows the UNION returned,
 *  which is at least the saved count, so the saved half is an upper bound. ~46K for the
 *  membership half at calibration (finding 70146-6, lane 70200). */
export function libraryTracksRows(
  members: number = CALIBRATION.libraryMembers,
  saved: number = 0,
): number {
  return (SCAN_PLUS_PROBE + 1) * members + SCAN_PLUS_PROBE * saved;
}

// ── The library-sync write path ─────────────────────────────────────────────────────────

/** Rows one orphan verdict reads with the identity-first predicate (db.ts ORPHAN_PREDICATE,
 *  lane 1910b). Its plan, from EXPLAIN QUERY PLAN: the play (index entry + row, 2), the
 *  cached-playlist EXISTS (one covering-index entry, 1), the play's own `tracks` row
 *  (autoindex entry + row, 2), then for each of the k rows sharing its identity and their m
 *  memberships an index entry and a row (2k + 2m). PLAN §8.2 measured k + m at 2.7 a play on
 *  average (max 7), so 5 + 5.4 ≈ 10. AN ESTIMATE FROM THE PLAN, not a measurement: one pass
 *  read off a store's counter is what would replace it. The member walk this replaced cost
 *  ~2 × the playlist's size per play (379.9 rows a play on the Oct 14 backup copy). */
const ORPHAN_ROWS_PER_PLAY = 10;

/** `recomputeOrphanFlags({})` — the UNSCOPED pass. No write path runs it since L10 (it is the
 *  one-time backfill and a manual repair); ledgered as `orphan_full_pass` if it ever does.
 *  Linear in plays now: the identity-first predicate no longer walks each play's playlist, so
 *  the old plays × (members / playlists) term is gone. ~0.22M at 21,950 plays, against the
 *  5,102,733 the member-walk pass read at that size (STORE_MIGRATION §3, measured Oct 13). */
export function orphanFullPassRows(plays: number = CALIBRATION.plays): number {
  return ORPHAN_ROWS_PER_PLAY * plays;
}

/** The pass a library-list rewrite runs after its purge, scoped to the playlists the purge
 *  deleted rows of (`recomputeOrphanFlags({ playlistIds })`, served by idx_plays_context).
 *  Its true size is the plays from those playlists, which the caller does not read; this
 *  models it as the average plays per playlist. Ledgered as `orphan_purge_pass`. One purged
 *  playlist at 21,950 plays and 115 playlists: ~1.9K rows. Zero purged runs no pass. */
export function orphanPurgePassRows(
  purgedPlaylists: number,
  plays: number = CALIBRATION.plays,
  playlists: number = CALIBRATION.playlists,
): number {
  return ORPHAN_ROWS_PER_PLAY * purgedPlaylists * (plays / playlists);
}

/** `storePlaylists`' rewrite branch, READ side: the change-probe's ordered scan of `playlists`
 *  (~180) plus the purge, `DELETE FROM playlist_tracks WHERE playlist_id NOT IN (SELECT id
 *  FROM playlists)`, which walks every membership row and probes the playlists key per row
 *  (~30.7K). ~30.9K at calibration. Its caller passes the store's size from the probe's rows:
 *  their count, and their track counts summed as the membership estimate (finding 70146-3).
 *
 *  Its WRITE side is the number the forensics actually saw — ~640 rows_written per rewrite
 *  (180 deletes + 180 inserts plus index bookkeeping; the 645 / 638 / 622 writes in the same
 *  burst buckets as the reads above) — but this ledger accounts rows_READ, so that figure
 *  stays in this comment rather than in the return value.
 *
 *  The probe half runs on EVERY library sync, including the two tiers that don't rewrite; at
 *  180 rows a few dozen times a day it sits below the noise floor of the residual it would
 *  feed, so only the rewrite branch is instrumented (same reasoning as playlistGridRows). */
export function playlistRewriteRows(
  members: number = CALIBRATION.libraryMembers,
  playlists: number = CALIBRATION.playlists,
): number {
  return playlists + SCAN_PLUS_PROBE * members;
}

// ── The render-path reads ───────────────────────────────────────────────────────────────

/** `readPlaysByDay` — one local day. The redundant UTC range bound lets
 *  `idx_plays_played_at` seek the day's ~90 rows instead of scanning the table, and the
 *  `source` subquery probes once per output row. ~180 at the typical day size. A frozen day
 *  served from the cache costs zero and is never ledgered. */
export function dayPlaysRows(playsInDay: number = TYPICAL_PLAYS_PER_DAY): number {
  return SCAN_PLUS_PROBE * playsInDay;
}

/** `readDailyStats` — the day strip. An indexed window of (days + 2) days with a `tracks`
 *  probe per play: ~2.9K for the default 14-day strip at the typical day size (the sibling
 *  sweep quotes the scan half of that, ~1.4K at 90 plays a day). Bounded by the window, not by
 *  history. Callers that know the real row count should pass it. */
export function dailyStatsRows(windowPlays: number = 16 * TYPICAL_PLAYS_PER_DAY): number {
  return SCAN_PLUS_PROBE * windowPlays;
}

/** `searchHistory` with a query — the `LIKE '%q%'` fallback, unindexable by construction.
 *  Its plan (lane 70146, on a 1,000-play fixture store; production's plan needs Turso's own
 *  statistics and was not read) walks `plays` newest first by `idx_plays_played_at`, probes
 *  `tracks` for each non-skipped play, and stops at the 300-row limit; each returned play
 *  also probes `contexts`. Modeled as a walk of every play with a probe each, plus the
 *  `matched` rows' probes: ~14.4K at calibration. An upper bound: a query that fills the
 *  limit stops early and skipped plays are not probed (a no-match query read 1,700 rows on
 *  that store against 2,000 modeled). Only reachable while the browser payloads are in
 *  flight or after both failed (docs/GOTCHAS.md, "If a query is slow, count the rows it
 *  SCANS"). The empty-query branch is a bounded indexed head/delta read and is not this. */
export function searchHistoryLikeRows(plays: number = CALIBRATION.plays, matched: number = 0): number {
  return SCAN_PLUS_PROBE * plays + matched;
}

/** "Describe a playlist"'s own reads, per preview (lane 70290, src/lib/ai/describe-run.ts): each
 *  named playlist's cached tracks (`getPlaylistTracks`, ≤ 4 a rule), Liked Songs
 *  (`getLikedForDescribe`) and the identity probe for uris and lengths (`getTracksByIdentity`,
 *  capped at 2,000 identities for a length filter plus ≤ 500 for uris). Each is a seek or walk
 *  with a `tracks` probe per row, so the caller passes the rows they returned. No read caps a
 *  playlist or Liked Songs (both are read whole), so no fixed bound holds: the worst preview grows
 *  with the user's sizes, `describePlaylistWorstRows` below (lane 70322, finding 70291-8). Four
 *  500-song playlists and 2,000 Liked Songs model 13K; four 5,000-song playlists and 2,000 Liked
 *  Songs model 49K. ≤ 20 previews a user a day (rule.ts DESCRIBE_DAILY_CAP). The two search
 *  payloads it also reads are cached (read fresh and uncached on a rerun, describe-run.ts
 *  `runRule`) and charge their own rebuilds (`history_payload`,
 *  `library_payload`); the grid is not instrumented (`playlistGridRows`). A model from the plans,
 *  not a measurement. */
export function describePlaylistRows(rowsRead: number): number {
  return SCAN_PLUS_PROBE * rowsRead;
}

/** The identity probe's most identities a pass (one `run`): describe-run.ts MAX_DURATION_PROBE
 *  (2,000, a length filter) plus rule.ts MAX_LIMIT (500, uris for the picked songs). A preview that
 *  reruns (describe-run.ts `runRule`) probes again, so up to twice this a preview. Repeated here because
 *  this file imports nothing; tests/lane70322-describe-read-bound.test.ts pins it to both. */
export const DESCRIBE_PROBE_MAX_IDENTITIES = 2_500;

/** "Describe a playlist"'s worst preview for a user's sizes: every named playlist (≤ 4 a rule,
 *  their songs summed), Liked Songs, and the full probe, charged as `describePlaylistRows`
 *  charges them. One rule reaches all of it (the library as source, four playlist filters, a
 *  Liked filter and a length filter). The probe is counted at one row per identity; each extra
 *  row Spotify's re-issues return adds 2 more. Named for the bound, NOT instrumented: the ledger
 *  charges the rows a preview really returned. This is the worst single pass; a rerun
 *  (describe-run.ts `runRule`) shares the playlists and Liked Songs read but probes again in the
 *  same charge, so up to one more DESCRIBE_PROBE_MAX_IDENTITIES. */
export function describePlaylistWorstRows(namedPlaylistSongs: number, likedSongs: number): number {
  return describePlaylistRows(namedPlaylistSongs + likedSongs + DESCRIBE_PROBE_MAX_IDENTITIES);
}

/** `readStoredPlaylists` — the playlist grid, one row per playlist: ~180. Named for
 *  completeness and NOT instrumented: at 180 rows a handful of times a day it is below the
 *  noise floor of the residual it would feed. */
export function playlistGridRows(playlists: number = CALIBRATION.playlists): number {
  return playlists;
}

// ── The instrument's own cost ───────────────────────────────────────────────────────────

/** What one `ledgerAdd` costs: a primary-key probe plus the upsert. At the post-fix traffic
 *  of roughly 1,500 instrumented calls a day that is ~3K rows/day against a ~0.69M/day
 *  budget — the price of knowing where the rest went. Not itself ledgered: an instrument
 *  that measures itself never terminates. */
export const LEDGER_WRITE_ROWS = 2;

/** `/api/cron/usage-check`'s own DB cost: one bounded range read of the reconciled day (one
 *  row per reader, ~15) plus the two reconciliation upserts. The platform API calls are HTTP
 *  and cost no rows. */
export const USAGE_CHECK_ROWS = 30;

// ── The reader names, in the order /usage lists them ────────────────────────────────────

/** Every reader instrumented above, ordered the way this file is ordered: the sync path, the
 *  derived payloads, the library-sync write path, the render reads, then the instrument's own
 *  cost. The ORDER IS THE POINT. /usage renders one day at a time and draws every name on
 *  every day, zero-filled, so a reader keeps the same line whichever day is on screen and two
 *  days can be compared by eye instead of by re-reading labels — which is impossible if the
 *  rows follow whatever the ledger happened to record that day.
 *
 *  A name in the ledger that is missing here still renders; it just sorts after these,
 *  alphabetically. So instrumenting a new path never hides it — it only shows up out of
 *  order until it is added here, next to the cost it is charged. */
export const LEDGER_READERS = [
  "sync_tick_steady",
  "sync_tick_landed",
  "sync_onload",
  "history_refresh",
  "alltime_recompute",
  "contexts_full_pass",
  "history_payload",
  "alltime_list",
  "library_payload",
  "unique_song_count",
  "library_tracks",
  "orphan_full_pass",
  "orphan_purge_pass",
  "playlist_rewrite",
  "day_strip",
  "day_plays",
  "search_fallback",
  "describe_playlist",
  "usage_check",
] as const;

/** Written by the reconciliation below, never by a read path: the meter for the day, the part
 *  of it the model does not explain, and the marker for a day whose meter could not be read.
 *  The leading underscore is what separates instrument output from spend everywhere this
 *  table is summed (db.ts `ledgerDayModeledTotal`). */
export const RESERVED_READERS = ["_platform_total", "_residual", "_platform_error"] as const;

// ── Reconciliation ──────────────────────────────────────────────────────────────────────
// The residual is the whole point: platform_rows_read − Σ(ledger) for a UTC day. A residual
// near zero means the model explains the burn; a large one means a read path is spending
// rows that nothing in this file knows about, which is precisely the condition that went
// undetected for a month.
//
// THE THRESHOLDS BELOW ARE PROVISIONAL. They are set to catch a burn of the shape that
// actually happened (millions of unattributed rows), not calibrated against a known
// distribution of the residual — nobody has one yet. Two experiments have to land before
// they mean anything: P2/P4 in docs/READ_QUOTA.md, which measure the platform counter's
// POSTING LAG (usage attributed to a day can still be arriving when the next day's cron
// reads it, which shows up as a spurious positive residual and then a matching negative one
// the day after). Until those calibrate the lag, expect to re-tune these — and treat a
// single day's alarm as an invitation to look, not a proof.

/** Absolute floor: a residual under a million rows is never worth an email. At the post-fix
 *  ~0.69M/day budget this is more than a day's entire spend. */
export const RESIDUAL_FLOOR_ROWS = 1_000_000;
/** Relative bar: half the day's platform total. Anything that unexplained is a path, not
 *  model drift. */
export const RESIDUAL_FRACTION = 0.5;
/** Below this much traffic on the day, don't alarm at all — a quiet day's residual is
 *  dominated by the posting lag and by paths too small to instrument. */
export const RESIDUAL_MIN_PLATFORM_ROWS = 200_000;

export type ResidualVerdict = {
  /** platform − ledger. Positive = the platform counter saw rows the model didn't explain.
   *  Negative = the model over-charged (the landed-tick bias above was the known source
   *  until lane 70200 moved the recompute's charge into its read; the upper-bound terms,
   *  such as `searchHistoryLikeRows` and `libraryTracksRows`' saved half, remain). */
  residual: number;
  /** The bar |residual| had to clear, for the record in the alarm body. */
  threshold: number;
  alarm: boolean;
};

/** The alarm decision, as a pure function so it can be tested on both sides of the line.
 *  Alarms when the day had real traffic AND the unexplained part exceeds both bars. */
export function residualVerdict(platformRows: number, ledgerRows: number): ResidualVerdict {
  const residual = platformRows - ledgerRows;
  const threshold = Math.max(RESIDUAL_FLOOR_ROWS, RESIDUAL_FRACTION * platformRows);
  return {
    residual,
    threshold,
    alarm: platformRows > RESIDUAL_MIN_PLATFORM_ROWS && Math.abs(residual) > threshold,
  };
}
