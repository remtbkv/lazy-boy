// The search payloads' format tokens (db.ts, "The payload FORMATS"). Their own module because the
// browser needs them too: the IndexedDB copy is keyed by the shape this build reads
// (search-cache.ts), and db.ts is server-only.
export const LIBRARY_INDEX_SHAPE = "v1";
// v2 added the per-song durationMs slot (Home derives its day lists from this payload).
// v3 marks a catalog (backfill) play with a fourth slot, so the day lists can skip it.
// v4 gives a real play its listened seconds, [t, m, s, 0, listenedS], so the day lists file it by its start (review of
// lane 72720, item 2).
// v5: listenedS counts from the play's start to the minute it ended (play-day.ts startBackSec), no longer its run
// (lane 72745); s2 and e3 below likewise.
export const HISTORY_INDEX_SHAPE = "v5";
// One month of the history, or the catalog rows (P3, history-segments.ts): a play is
// [track, minute, source, listenedS]. Moving it re-fetches every segment.
export const HISTORY_SEGMENT_SHAPE = "s2";
// Home's built search set as one browser record (home/search-set.ts, lane 71793): its entries with their folded
// names. Move it with any change to that record's body or to han-fold.ts's table (the stored folds would be stale).
// e2 stores each play's listenedS and catalog mark (review of lane 72720, item 3), which the day scope reads.
export const SEARCH_SET_SHAPE = "e3";
