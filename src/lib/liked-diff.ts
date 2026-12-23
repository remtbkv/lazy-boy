// The Liked Songs change for a friend with thousands (docs/multi-user/PLAN.md §7.7, scale 3). Pure;
// known answers in tests/liked-diff.test.ts.
//
// Today `storeSavedTracks` diffs on (added_at, position) (store-diff.ts `diffKeyed`), and Spotify
// lists Liked newest first, so one like moves every row's position and rewrites all N rows, though
// nothing reads `position`; and any change in the count or the newest added_at refetches the whole
// list. Here position is out of the diff, so a like writes one row, and the list is read from the
// newest page until a stored (track, added_at) appears, with a full refetch only when the count
// still disagrees afterwards. Phase 3's turn swaps the calls in `storeSavedTracks` and the
// library scan (store-diff.ts is lane 1910's file).

export type LikedRow = { trackId: string; addedAt: string | null };

const pair = (r: LikedRow) => `${r.trackId}\n${r.addedAt ?? ""}`;

/** Rows new or with a moved added_at → upserts; stored ids no longer liked → deletes. */
export function likedDiff(incoming: LikedRow[], stored: LikedRow[]): { upserts: LikedRow[]; deletes: string[] } {
  const byId = new Map(stored.map((r) => [r.trackId, r.addedAt ?? null]));
  const ids = new Set(incoming.map((r) => r.trackId));
  return {
    upserts: incoming.filter((r) => !byId.has(r.trackId) || byId.get(r.trackId) !== (r.addedAt ?? null)),
    deletes: stored.filter((r) => !ids.has(r.trackId)).map((r) => r.trackId),
  };
}

export type LikedHeadVerdict =
  /** No stored row in what has been read: read the next page. */
  | { kind: "more" }
  /** Write these. */
  | { kind: "diff"; upserts: LikedRow[]; deletes: string[] }
  /** Something the head cannot see changed (an unlike): refetch the whole list. */
  | { kind: "refetch" };

/** After each page of `/me/tracks`, newest first: `read` is every row so far, `total` Spotify's
 *  count, `exhausted` whether the last page had no `next`. `storedTotal`: Spotify's count when
 *  `stored` was written (meta liked_total); the head is enough when the count grew from it by the
 *  new rows, and `stored.length` stands in while it is unknown (0). Spotify's count includes items
 *  the store drops (normTrack), so comparing with `stored.length` alone refetched the whole list on
 *  every like of a list holding one (lane 71805, audit 71804 F5). */
export function likedHead(
  read: LikedRow[],
  total: number,
  stored: LikedRow[],
  exhausted: boolean,
  storedTotal?: number,
): LikedHeadVerdict {
  const storedPairs = new Set(stored.map(pair));
  const met = read.findIndex((r) => storedPairs.has(pair(r)));
  if (met === -1) return exhausted ? { kind: "diff", ...likedDiff(read, stored) } : { kind: "more" };
  const head = read.slice(0, met);
  const storedIds = new Set(stored.map((r) => r.trackId));
  const after = (storedTotal || stored.length) + head.filter((r) => !storedIds.has(r.trackId)).length;
  if (after === total) return { kind: "diff", upserts: head, deletes: [] };
  return exhausted ? { kind: "diff", ...likedDiff(read, stored) } : { kind: "refetch" };
}

/** A Liked read that outlives one rescan (lane 71812, 71740 A5), kept in `meta.liked_fill`. The list
 *  is newest first, so the rows read so far are every row with `added_at` above `lo`, plus `tie`,
 *  the ids read whose `added_at` equals `lo` (rows sharing a second can straddle a page). `offset`
 *  is where the next page starts; `total` and `top` are the list's count and newest `added_at` when
 *  the read began, stamped when it ends so the next probe sees any move made during the read. */
export type LikedFill = { offset: number; lo: string | null; tie: string[]; total: number; top: string | null };

export const newLikedFill = (total: number, top: string | null): LikedFill => ({ offset: 0, lo: null, tie: [], total, top });

const at = (r: LikedRow) => r.addedAt ?? "";

/** Whether the read has already passed `r`. */
export function likedFillRead(f: LikedFill, r: LikedRow): boolean {
  if (f.lo === null) return false;
  return at(r) > f.lo || (at(r) === f.lo && f.tie.includes(r.trackId));
}

/** One page of a Liked read, read at `offset`: the rows to write (new, or a moved `added_at`), the
 *  stored ids to delete (no longer in the part of the list the read has now covered), and the read
 *  after it. `last`: the page had no `next`, so everything older than its rows is covered too. */
export function likedFillStep(
  f: LikedFill,
  stored: LikedRow[],
  rows: LikedRow[],
  offset: number,
  last: boolean,
): { upserts: LikedRow[]; deletes: string[]; fill: LikedFill } {
  const fresh = rows.filter((r) => !likedFillRead(f, r));
  const lo = fresh.length > 0 ? at(fresh[fresh.length - 1]) : f.lo;
  const seen = new Set([...(lo === f.lo ? f.tie : []), ...fresh.map((r) => r.trackId)]);
  const tie = [...(lo === f.lo ? f.tie : []), ...fresh.filter((r) => at(r) === lo).map((r) => r.trackId)];
  const covered = (a: string) => (f.lo === null || a <= f.lo) && (last || (lo !== null && a > lo));
  const prior = new Set(f.lo === null ? [] : f.tie);
  return {
    upserts: likedDiff(fresh, stored).upserts,
    deletes: stored.filter((s) => !seen.has(s.trackId) && !prior.has(s.trackId) && covered(at(s))).map((s) => s.trackId),
    fill: { ...f, offset: offset + rows.length, lo, tie: [...new Set(tie)] },
  };
}
