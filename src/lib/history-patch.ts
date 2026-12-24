// Patch the in-browser history search payload with plays that just landed, so a listen is
// searchable the moment the refresh reports it. The server payload itself is rebuilt at
// most every 10 min (db.ts, the slow marker) because a rebuild is a full plays scan
// against the primary; a landed play, though, is an APPEND, and the client already holds
// the whole index in memory — so freshness costs the delta, not a rebuild. The next cold
// load gets the reconciled server payload; mid-visit, payload + patches are the complete
// picture, except for a play that lands in a minute OLDER than the payload's newest held
// minute (a late sync or the backstop replay, below): the delta carries only plays at or
// after that minute (history-actions.ts, `minuteOf(r) >= sinceMinute`), so such a play
// reaches the page at the next cold load (finding 70880-1).
//
// Shapes are structural mirrors of den-home's HistoryPayload wire tuples and the
// TrackStats fields the patch consumes — no imports, so this stays a pure function a
// plain node run can known-answer test.

export type HistoryPayloadShape = {
  images: string[];
  albums: string[];
  sources: string[];
  tracks: [string, string, number, number, number][];
  // Widened with history-days.ts's play (lane 71484, P3): a play merged from the segments is
  // [t, m, s, 0, listenedS].
  plays: [number, number, number, (0 | 1)?, number?][];
};

export type NewPlayRow = {
  name: string;
  artist: string;
  album: string | null;
  albumImage: string | null;
  durationMs: number | null;
  lastPlayed: string; // this play's ISO timestamp (searchHistory returns one row per play)
  source: string | null;
  /** The play's plays.listened_ms (the refresh delta selects it, lane 71486): a number makes the patched play
   *  [t, m, s, 0, listenedS] like a merged month play; null (not yet ruled) takes the run the store gives a play with
   *  no predecessor, the song's length (skip-rule.ts listenedMs; 600 s when unknown, 0 under 5 s), so it is filed by
   *  that start rather than by its end until the next load (review of lane 72720, item 6); absent keeps the
   *  three-slot play. */
  listenedMs?: number | null;
};

/** The most rows the refresh's delta carries (history-actions.ts refreshHistoryAction, searchHistory("", DELTA_ROWS)).
 *  A shorter delta is every real play at minutes >= the `since` it answered (finding 71783-F7). */
export const DELTA_ROWS = 50;

/** skip-rule.ts listenedMs for a play with no predecessor: the song's length (LISTEN_FALLBACK_MS,
 *  600 s, when unknown), 0 under LISTEN_MIN_MS (5 s). Copied, not imported, so this file stays import-free. */
function fullRunMs(durationMs: number): number {
  const ms = durationMs > 0 ? durationMs : 600_000;
  return ms < 5_000 ? 0 : ms;
}

/** play-day.ts startBackSec, the segments' `listenedS`: the seconds from the play's start to the minute it ended.
 *  Copied for the same reason. */
function startBackS(endMs: number, ranMs: number): number {
  return Math.max(0, Math.ceil((ranMs - (endMs - Math.floor(endMs / 60_000) * 60_000)) / 1000));
}

/** Returns a NEW payload with `newPlays` (newest-first, as searchHistory returns them)
 *  merged in, newest first; plays already present — matched on (track identity, epoch minute),
 *  counted per key so a second play of a song in the same minute still lands — are not
 *  added again: a minute something lands in is rebuilt from the delta's rows of the keys it
 *  re-delivers (finding 70826-1), and a delta that lands nothing returns the same `plays`, so
 *  re-applying an overlapping delta is idempotent.
 *
 *  `coveredFrom`, when given, says the delta lists every real play at minutes >= it: a held real play there that the
 *  delta does not list is no longer one (the store ruled it skipped after an earlier delta delivered it pending), so
 *  it is dropped (finding 71783-F7). Leave it out when the delta may have been cut at DELTA_ROWS. */
export function patchHistoryPayload(
  hist: HistoryPayloadShape,
  newPlays: NewPlayRow[],
  coveredFrom?: number,
): HistoryPayloadShape {
  const out: HistoryPayloadShape = {
    images: [...hist.images],
    albums: [...hist.albums],
    sources: [...hist.sources],
    tracks: [...hist.tracks],
    plays: hist.plays, // replaced below only if something new lands or a held play is dropped
  };
  const intern = (table: string[], v: string | null): number => {
    if (v == null || v === "") return -1;
    const at = table.indexOf(v);
    if (at >= 0) return at;
    table.push(v);
    return table.length - 1;
  };
  const trackAt = new Map<string, number>();
  out.tracks.forEach(([name, artist], i) => {
    const key = `${artist.toLowerCase()}\n${name.toLowerCase()}`;
    if (!trackAt.has(key)) trackAt.set(key, i);
  });
  // Seen-keys are IDENTITY:minute, not index:minute — the payload can hold the same song
  // under two track indices (dual Spotify ids), and an index-keyed set re-added a play the
  // payload already had under the sibling index (audit 2026-08-19, T2.5).
  const idxKey = out.tracks.map(
    ([name, artist]) => `${artist.toLowerCase()}\n${name.toLowerCase()}`,
  );
  // COUNTS per IDENTITY:minute, not a set: the payload carries only the minute, so a replay of
  // one song ending in the same minute as a play it holds shares that key, and a set dropped it
  // (finding 8026-3, lane 8057). Each key ends at max(payload, delta) plays: the re-delivered
  // boundary minute adds nothing, a same-minute replay adds one, and neither side holds a play
  // the store lacks. Distinct = the exact lastPlayed (the store keeps one play per played_at), so
  // a row repeated inside one delta still counts once.
  // WHICH plays a grown key holds took three rules. Landing the NEWEST `delta - payload` rows
  // assumed the payload holds the older plays of the minute (finding 70780-5); a sync can add an
  // older play after the payload holds a newer one (a play the sync, which takes any of the last
  // 50 the store lacks, missed earlier, or the backstop replay), and then the newer play landed
  // twice and the older play's source was lost (finding 70823-1). Matching held plays by source
  // first missed a held play whose derived source changed since the payload was built (db.ts, the
  // staleness bound: `source` and `ctx_orphan` can sit stale), which lost the older play's source
  // again (finding 70826-1), and putting a landed row right after its matched held play listed a
  // song's newest play of the minute below another song's older one (finding 70826-2). The payload
  // carries only the minute, so no match can tell which held play a row is. So the delta is the
  // truth for the minutes it re-delivers: refreshHistoryAction returns every stored play of each
  // minute at or after the client's newest (history-actions.ts, the `>=` filter and the
  // historyBehind cut-off), in played_at order. A minute something lands in (a key the delta
  // carries more distinct plays of than the payload holds) is rebuilt: each key of it the delta
  // carries at least as many plays of is replaced by the delta's rows, in delta order. A key the
  // delta carries fewer plays of keeps the payload's plays (the null-`sinceMinute` read takes the
  // newest `added` rows and can cut its oldest minute, and a held play can since have been ruled
  // skipped), so a rebuild never shrinks a key. A rebuilt row keeps a held play's track index (a
  // dual-id sibling) and catalog slot (NewPlayRow has none): the held play with its source first,
  // then the rest by rank. A minute nothing lands in is left as held, stale sources included.
  // The delta comes first, so the held pass reads only the keys it carries (finding 70826-4).
  const sourceAt = (v: string | null): number => {
    // The source's index without adding it: -1 for none, as intern; -2 (no held play carries
    // it) when the payload has no such source.
    if (v == null || v === "") return -1;
    const at = out.sources.indexOf(v);
    return at >= 0 ? at : -2;
  };
  const rows: { p: NewPlayRow; key: string; minute: number; id: string }[] = [];
  const deltaCount = new Map<string, number>();
  const seenExact = new Set<string>();
  let oldest = Infinity;
  for (const p of newPlays) {
    const key = `${p.artist.toLowerCase()}\n${p.name.toLowerCase()}`;
    const at = Date.parse(p.lastPlayed);
    if (seenExact.has(`${key}:${at}`)) continue;
    seenExact.add(`${key}:${at}`);
    const minute = Math.floor(at / 60000);
    const id = `${key}:${minute}`;
    deltaCount.set(id, (deltaCount.get(id) ?? 0) + 1);
    rows.push({ p, key, minute, id });
    if (minute < oldest) oldest = minute;
  }
  // id -> the plays positions holding it, in payload order; only ids the delta carries.
  const heldAt = new Map<string, number[]>();
  hist.plays.forEach(([t, m], i) => {
    if (m < oldest) return;
    const id = `${idxKey[t] ?? t}:${m}`;
    if (!deltaCount.has(id)) return;
    const at = heldAt.get(id);
    if (at) at.push(i);
    else heldAt.set(id, [i]);
  });
  // The delta lists every real play at minutes >= coveredFrom (finding 71783-F7): a held real play there that it does
  // not list was ruled skipped after an earlier delta delivered it pending, so it is dropped. Catalog plays and plays
  // below coveredFrom never are.
  const gone = new Set<number>();
  if (coveredFrom !== undefined) {
    hist.plays.forEach(([t, m, , catalog], i) => {
      if (m >= coveredFrom && catalog !== 1 && !deltaCount.has(`${idxKey[t] ?? t}:${m}`)) gone.add(i);
    });
  }
  const landing = new Set<number>();
  for (const [id, n] of deltaCount) {
    if (n > (heldAt.get(id)?.length ?? 0)) landing.add(Number(id.slice(id.lastIndexOf(":") + 1)));
  }
  if (landing.size === 0) {
    if (gone.size > 0) out.plays = hist.plays.filter((_, i) => !gone.has(i));
    return out;
  }
  const rebuilt = (id: string, minute: number) =>
    landing.has(minute) && (deltaCount.get(id) ?? 0) >= (heldAt.get(id)?.length ?? 0);
  // Each rebuilt row's held play (a plays position), keyed by its index in `rows`.
  const heldFor = new Map<number, number>();
  const dropped = new Set<number>();
  // id -> source index -> its held plays' positions in payload order, and how many are taken.
  const bySource = new Map<string, Map<number, { pos: number[]; used: number }>>();
  for (const [id, pos] of heldAt) {
    if (!rebuilt(id, Number(id.slice(id.lastIndexOf(":") + 1)))) continue;
    const by = new Map<number, { pos: number[]; used: number }>();
    for (const i of pos) {
      dropped.add(i);
      const s = hist.plays[i][2];
      const q = by.get(s);
      if (q) q.pos.push(i);
      else by.set(s, { pos: [i], used: 0 });
    }
    bySource.set(id, by);
  }
  const taken = new Set<number>();
  rows.forEach((r, k) => {
    const q = bySource.get(r.id)?.get(sourceAt(r.p.source));
    if (!q || q.used >= q.pos.length) return;
    const i = q.pos[q.used++];
    taken.add(i);
    heldFor.set(k, i);
  });
  const cursor = new Map<string, number>();
  rows.forEach((r, k) => {
    const pos = bySource.has(r.id) ? heldAt.get(r.id) : undefined;
    if (!pos || heldFor.has(k)) return;
    let c = cursor.get(r.id) ?? 0;
    while (c < pos.length && taken.has(pos[c])) c++;
    if (c < pos.length) {
      taken.add(pos[c]);
      heldFor.set(k, pos[c]);
    }
    cursor.set(r.id, c);
  });

  const fresh: HistoryPayloadShape["plays"] = [];
  rows.forEach(({ p, key, minute, id }, k) => {
    if (!rebuilt(id, minute)) return;
    const h = heldFor.get(k);
    let t = h === undefined ? trackAt.get(key) : hist.plays[h][0];
    if (t === undefined) {
      t = out.tracks.length;
      out.tracks.push([
        p.name,
        p.artist,
        intern(out.images, p.albumImage),
        intern(out.albums, p.album),
        // 0 = unknown, the same convention the server-built payload uses (db.ts HistoryTrack).
        p.durationMs ?? 0,
      ]);
      trackAt.set(key, t);
    }
    const play: HistoryPayloadShape["plays"][number] = [t, minute, intern(out.sources, p.source)];
    if (h !== undefined && hist.plays[h][3] === 1) play.push(1);
    else if (p.listenedMs !== undefined)
      play.push(0, startBackS(Date.parse(p.lastPlayed), p.listenedMs ?? fullRunMs(out.tracks[t][4])));
    fresh.push(play);
  });
  // Newest-first is a CONTRACT every consumer leans on (buildDays derives latestSource,
  // per-day fold order and `newest` from it) — so it is ENFORCED here, not assumed: the
  // delta is usually newer than the payload head, but a gap-filling sync or the backstop
  // replay can deliver older plays, and a blind prepend silently broke all three
  // derivations (wave-3 independent suite, E). Fast path when the assumption holds. The sort
  // is stable, so within a minute the delta's rows keep their played_at order and stay ahead
  // of the held plays a rebuild kept.
  const merged: HistoryPayloadShape["plays"] = [...fresh];
  hist.plays.forEach((play, i) => {
    if (!dropped.has(i) && !gone.has(i)) merged.push(play);
  });
  for (let i = 1; i < merged.length; i++) {
    if (merged[i][1] > merged[i - 1][1]) {
      merged.sort((a, b) => b[1] - a[1]);
      break;
    }
  }
  out.plays = merged;
  return out;
}
