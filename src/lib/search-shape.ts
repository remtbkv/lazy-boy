// The search payloads' format tokens (db.ts, "The payload FORMATS"). Their own module because the
// browser needs them too: the IndexedDB copy is keyed by the shape this build reads
// (search-cache.ts), and db.ts is server-only.
export const LIBRARY_INDEX_SHAPE = "v1";
// v2 added the per-song durationMs slot (Home derives its day lists from this payload).
// v3 marks a catalog (backfill) play with a fourth slot, so the day lists can skip it.
export const HISTORY_INDEX_SHAPE = "v3";
// One month of the history, or the catalog rows (P3, history-segments.ts): a play is
// [track, minute, source, listenedS]. Moving it re-fetches every segment.
export const HISTORY_SEGMENT_SHAPE = "s1";
