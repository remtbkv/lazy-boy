// Patch the in-browser history search payload with plays that just landed, so a listen is
// searchable the moment the refresh reports it. The server payload itself is rebuilt at
// most every 10 min (db.ts, the slow marker) because a rebuild is a full plays scan
// against the primary; a landed play, though, is an APPEND, and the client already holds
// the whole index in memory — so freshness costs the delta, not a rebuild. The next cold
// load gets the reconciled server payload; mid-visit, payload + patches are the complete
// picture.
//
// Shapes are structural mirrors of den-home's HistoryPayload wire tuples and the
// TrackStats fields the patch consumes — no imports, so this stays a pure function a
// plain node run can known-answer test.

export type HistoryPayloadShape = {
  images: string[];
  albums: string[];
  sources: string[];
  tracks: [string, string, number, number, number][];
  plays: [number, number, number, 1?][];
};

export type NewPlayRow = {
  name: string;
  artist: string;
  album: string | null;
  albumImage: string | null;
  durationMs: number | null;
  lastPlayed: string; // this play's ISO timestamp (searchHistory returns one row per play)
  source: string | null;
};

/** Returns a NEW payload with `newPlays` (newest-first, as searchHistory returns them)
 *  merged in front; plays already present — matched on (track identity, epoch minute),
 *  counted per key so a second play of a song in the same minute still lands — are
 *  skipped, so re-applying an overlapping delta is idempotent. */
export function patchHistoryPayload(
  hist: HistoryPayloadShape,
  newPlays: NewPlayRow[],
): HistoryPayloadShape {
  const out: HistoryPayloadShape = {
    images: [...hist.images],
    albums: [...hist.albums],
    sources: [...hist.sources],
    tracks: [...hist.tracks],
    plays: hist.plays, // replaced below only if something new lands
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
  // (finding 8026-3, lane 8057). Only the delta's distinct plays under a key beyond the payload's
  // count land, so each key ends at max(payload, delta) plays: the re-delivered boundary minute
  // adds nothing, a same-minute replay adds one, and neither side holds a play the store lacks.
  // The ones that land are the NEWEST `delta - payload` of the key: the payload was built before
  // them, so it holds the older plays of the minute, and pushing the oldest instead gave a replay
  // from another context the older play's source (finding 70780-5). Distinct = the exact
  // lastPlayed (the store keeps one play per played_at), so a row repeated inside one delta still
  // counts once.
  // A sync can still add an older play of a minute after the payload holds a newer one (a play
  // the sync, which takes any of the last 50 the store lacks, missed earlier, or the backstop
  // replay), and then the newest rows are the ones the payload holds: the newer play landed twice
  // and the older play's source was lost (finding 70823-1). So held plays are matched by source
  // first: a delta row whose source a held play of its key carries is that play and is skipped,
  // and the rank rule above decides among the rest. A row landing older than a matched one goes
  // right after that held play, not in front of the minute, so the key's newest play stays first.
  const held = new Map<string, number>();
  // id -> source index -> the plays positions holding it, newest first, and how many are matched.
  const heldAt = new Map<string, Map<number, { pos: number[]; used: number }>>();
  out.plays.forEach(([t, m, s], i) => {
    const id = `${idxKey[t] ?? t}:${m}`;
    held.set(id, (held.get(id) ?? 0) + 1);
    let bySource = heldAt.get(id);
    if (!bySource) heldAt.set(id, (bySource = new Map()));
    const at = bySource.get(s);
    if (at) at.pos.push(i);
    else bySource.set(s, { pos: [i], used: 0 });
  });
  // The source's index without adding it: -1 for none, as intern; -2 (no held play carries it)
  // when the payload has no such source.
  const sourceAt = (v: string | null): number => {
    if (v == null || v === "") return -1;
    const at = out.sources.indexOf(v);
    return at >= 0 ? at : -2;
  };
  const deltaCount = new Map<string, number>();
  const countedExact = new Set<string>();
  for (const p of newPlays) {
    const key = `${p.artist.toLowerCase()}\n${p.name.toLowerCase()}`;
    const at = Date.parse(p.lastPlayed);
    if (countedExact.has(`${key}:${at}`)) continue;
    countedExact.add(`${key}:${at}`);
    const id = `${key}:${Math.floor(at / 60000)}`;
    deltaCount.set(id, (deltaCount.get(id) ?? 0) + 1);
  }
  const landed = new Map<string, number>();
  const anchor = new Map<string, number>(); // id -> plays position of its latest matched held play
  const after = new Map<number, [number, number, number][]>(); // plays position -> rows landing after it
  const seenExact = new Set<string>();

  const fresh: [number, number, number][] = [];
  for (const p of newPlays) {
    const key = `${p.artist.toLowerCase()}\n${p.name.toLowerCase()}`;
    let t = trackAt.get(key);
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
    const at = Date.parse(p.lastPlayed);
    const minute = Math.floor(at / 60000);
    const id = `${key}:${minute}`;
    if (seenExact.has(`${key}:${at}`)) continue;
    seenExact.add(`${key}:${at}`);
    const match = heldAt.get(id)?.get(sourceAt(p.source));
    if (match && match.used < match.pos.length) {
      anchor.set(id, match.pos[match.used++]);
      continue;
    }
    const n = landed.get(id) ?? 0; // the key's unmatched rows land newest first, up to the quota
    if (n >= (deltaCount.get(id) ?? 0) - (held.get(id) ?? 0)) continue;
    landed.set(id, n + 1);
    const play: [number, number, number] = [t, minute, intern(out.sources, p.source)];
    const pos = anchor.get(id);
    if (pos === undefined) fresh.push(play);
    else {
      const rows = after.get(pos);
      if (rows) rows.push(play);
      else after.set(pos, [play]);
    }
  }
  if (fresh.length === 0 && after.size === 0) return out;
  // Newest-first is a CONTRACT every consumer leans on (buildDays derives latestSource,
  // per-day fold order and `newest` from it) — so it is ENFORCED here, not assumed: the
  // delta is usually newer than the payload head, but a gap-filling sync or the backstop
  // replay can deliver older plays, and a blind prepend silently broke all three
  // derivations (wave-3 independent suite, E). Fast path when the assumption holds.
  const merged: HistoryPayloadShape["plays"] = [...fresh];
  hist.plays.forEach((play, i) => {
    merged.push(play);
    const rows = after.get(i);
    if (rows) merged.push(...rows);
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
