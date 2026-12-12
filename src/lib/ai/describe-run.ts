// "Describe a playlist" (lane 70290): run a VALIDATED rule (rule.ts) over the user's own store.
//
// No model text reaches a query. The rule picks among fixed reads with bound parameters (the
// loaders below) and everything else is code over their rows: names the user typed are matched
// through lib/filter.ts's fuzzy match and han-fold, songs are matched across sources by the app's
// identity, lower(artist) + lower(title) (FEATURES.md: Spotify hands one song different ids in a
// playlist and in recently-played, so an id join would drop plays).
//
// Reads, and only those the rule needs (costs in read-costs.ts `describePlaylistRows`):
//   the playlist grid (cached) to resolve a playlist name; a named playlist's cached tracks;
//   Liked Songs; the two search payloads Home already loads (cached on their versions) for the
//   whole library and for every play; and the identity probe for a uri or a length a payload
//   does not carry. When that probe misses a picked song, the rule runs once more over the
//   payloads read fresh (runRule). Skipped and catalog (backfill) plays never count, as in Home's lists.
import type { DescribeTrackRow, HistoryIndex, LibraryIndex, UserStore } from "@/lib/db";
import { fuzzyFilter } from "@/lib/filter";
import { matchForm, type DescribeRule, type Filter } from "./rule";

/** A length filter or sort refuses past this many songs of unknown length: probing more would
 *  cost ~2 rows each (the whole library at Rem's size is ~27K rows a preview). */
export const MAX_DURATION_PROBE = 2_000;

export type DescribeLoaders = {
  playlists(): Promise<{ id: string; name: string }[]>;
  playlistTracks(id: string): Promise<DescribeTrackRow[]>;
  liked(): Promise<DescribeTrackRow[]>;
  /** `fresh`: read past the cache, for the rerun when the probe missed a payload song (runRule). */
  library(fresh?: boolean): Promise<LibraryIndex>;
  history(fresh?: boolean): Promise<HistoryIndex>;
  tracksByIdentity(keys: { artist: string; name: string }[]): Promise<DescribeTrackRow[]>;
  /** Rows the uncached reads returned, for the `describe_playlist` ledger line. */
  rowsRead(): number;
};

export type DescribeRow = {
  title: string;
  artist: string;
  album: string | null;
  durationMs: number | null;
  /** Plays counted the way the rule counts them (its first plays filter's window), or all-time;
   *  null when the rule read no history. */
  plays: number | null;
  uri: string;
};

export type RunResult =
  | { ok: true; count: number; rows: DescribeRow[]; uris: string[]; playlistNames: Record<string, string> }
  | { ok: false; error: string };

type Song = {
  key: string;
  title: string;
  artist: string;
  album: string | null;
  durationMs: number | null;
  uri: string | null;
};
/** A song's real plays: [minute, From label or null], newest first. */
type Plays = [minute: number, source: string | null][];

const keyOf = (artist: string, title: string) => `${artist.toLowerCase()}\n${title.toLowerCase()}`;

class Refusal extends Error {}

/** One preview's memo of a read by its key (runRule). */
type Once = <T>(k: string, f: () => Promise<T>) => Promise<T>;

/** The store's loaders for one request; uncached rows are counted. runRule reads Liked, each
 *  playlist and the grid at most once a preview; a rerun reads the payloads (fresh) and probes again. */
export function storeLoaders(store: UserStore): DescribeLoaders {
  let rows = 0;
  const counted = async <T>(p: Promise<T[]>): Promise<T[]> => {
    const r = await p;
    rows += r.length;
    return r;
  };
  return {
    playlists: async () => (await store.getStoredPlaylists()).map((p) => ({ id: p.id, name: p.name })),
    playlistTracks: async (id) =>
      (await counted(store.getPlaylistTracks(id)))
        .filter((t) => t.uri && t.title)
        .map((t) => ({
          uri: t.uri,
          title: t.title,
          artist: t.artist,
          album: t.album ?? null,
          durationMs: t.durationMs ?? null,
        })),
    liked: () => counted(store.getLikedForDescribe()),
    // A null version reads the payload fresh and caches nothing (db.ts getLibraryIndex); that
    // read charges its own ledger line (library_payload / history_payload), so it is not counted here.
    library: async (fresh) => store.getLibraryIndex(fresh ? null : await store.getLibraryIndexVersion()),
    history: async (fresh) => store.getHistoryIndex(fresh ? null : await store.getHistoryIndexVersion()),
    tracksByIdentity: (keys) => counted(store.getTracksByIdentity(keys)),
    rowsRead: () => rows,
  };
}

/** The user's words for a playlist → one playlist, or a plain refusal. */
function resolvePlaylist(all: { id: string; name: string }[], words: string): { id: string; name: string } {
  const w = matchForm(words);
  const exact = all.filter((p) => matchForm(p.name) === w);
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) throw new Refusal(`${exact.length} playlists are named “${words}”. Rename one, then try again.`);
  const fuzzy = fuzzyFilter(all, words, (p) => p.name);
  if (fuzzy.length === 1) return fuzzy[0];
  if (fuzzy.length === 0) throw new Refusal(`No playlist matches “${words}”.`);
  const whole = fuzzy.filter((p) => matchForm(p.name).includes(w));
  if (whole.length === 1) return whole[0];
  const names = fuzzy.slice(0, 5).map((p) => `“${p.name}”`).join(", ");
  throw new Refusal(
    `“${words}” matches ${fuzzy.length} playlists: ${names}${fuzzy.length > 5 ? ", …" : ""}. Type more of the name.`,
  );
}

/** A day in the user's zone → the UTC epoch minute it starts at. */
function dayStartMinute(day: string, offsetMin: number): number {
  const [y, m, d] = day.split("-").map(Number);
  return Date.UTC(y, m - 1, d) / 60_000 - offsetMin;
}

function windowOf(f: { from?: string; to?: string }, offsetMin: number): [number, number] {
  return [
    f.from ? dayStartMinute(f.from, offsetMin) : -Infinity,
    f.to ? dayStartMinute(f.to, offsetMin) + 24 * 60 : Infinity,
  ];
}

const usesHistory = (rule: DescribeRule) =>
  rule.source.kind === "history" ||
  rule.filters.some((f) => f.type === "plays" || f.type === "first_played" || f.type === "last_played") ||
  (rule.sort !== undefined && ["plays", "last_played", "first_played"].includes(rule.sort.by));

export async function runRule(
  rule: DescribeRule,
  loaders: DescribeLoaders,
  ctx: { offsetMin: number; maxDurationProbe?: number },
): Promise<RunResult> {
  try {
    const cap = ctx.maxDurationProbe ?? MAX_DURATION_PROBE;
    // Liked Songs, each named playlist and the grid: each read at most once per preview. They are
    // live store reads (the grid cached on the write marker, db.ts getStoredPlaylists), so the
    // rerun would get the same rows again; both runs share this memo.
    // (lane 70758, finding 70702-1)
    const memo = new Map<string, Promise<unknown>>();
    const once: Once = <T>(k: string, f: () => Promise<T>): Promise<T> => {
      if (!memo.has(k)) memo.set(k, f());
      return memo.get(k) as Promise<T>;
    };
    const first = await run(rule, loaders, once, ctx.offsetMin, cap, false);
    if (!first.missed) return first.result;
    // Every `tracks` row has a uri, so a picked payload song the probe cannot find was re-tagged
    // in place after its cached payload was built (lane 70692, finding 70645-1): the library
    // payload's version does not move for that (~24h bound) and the history payload's is up to
    // 10 min late (db.ts). Run once more over payloads read fresh.
    return (await run(rule, loaders, once, ctx.offsetMin, cap, true)).result;
  } catch (e) {
    if (e instanceof Refusal) return { ok: false, error: e.message };
    throw e;
  }
}

async function run(
  rule: DescribeRule,
  loaders: DescribeLoaders,
  once: Once,
  offsetMin: number,
  probeCap: number,
  fresh: boolean,
): Promise<{ result: RunResult; missed: number }> {
  const liked = () => once("liked", () => loaders.liked());
  const playlistTracks = (id: string) => once(`pl:${id}`, () => loaders.playlistTracks(id));

  // 1. The playlists the user named, resolved by code.
  const playlistNames: Record<string, string> = {};
  const resolved = new Map<string, string>(); // words → playlist id
  const words = [
    ...(rule.source.kind === "playlist" ? [rule.source.name] : []),
    ...rule.filters.flatMap((f) => (f.type === "playlist" ? [f.name] : [])),
  ];
  if (words.length) {
    const all = await once("grid", () => loaders.playlists());
    for (const w of words) {
      const p = resolvePlaylist(all, w);
      resolved.set(w, p.id);
      playlistNames[w] = p.name;
    }
  }

  // 2. Every play, per song (only when the rule needs plays).
  const history = usesHistory(rule) ? await loaders.history(fresh) : null;
  const plays = new Map<string, Plays>();
  const historyLength = new Map<string, number>();
  const historySongs: Song[] = [];
  if (history) {
    history.tracks.forEach(([title, artist, , album, durationMs]) => {
      const key = keyOf(artist, title);
      historySongs.push({ key, title, artist, album: history.albums[album] ?? null, durationMs: durationMs || null, uri: null });
      if (durationMs) historyLength.set(key, durationMs);
    });
    for (const [track, minute, source, catalog] of history.plays) {
      if (catalog === 1) continue;
      const song = historySongs[track];
      if (!song) continue;
      let list = plays.get(song.key);
      if (!list) plays.set(song.key, (list = []));
      list.push([minute, history.sources[source] ?? null]);
    }
  }

  // 3. The candidates, in the source's own order, one per song.
  let source: Song[];
  const fromRows = (r: DescribeTrackRow[]): Song[] =>
    r.map((t) => ({
      key: keyOf(t.artist, t.title),
      title: t.title,
      artist: t.artist,
      album: t.album,
      durationMs: t.durationMs || null,
      uri: t.uri,
    }));
  switch (rule.source.kind) {
    case "liked":
      source = fromRows(await liked());
      break;
    case "playlist":
      source = fromRows(await playlistTracks(resolved.get(rule.source.name)!));
      break;
    case "history":
      source = historySongs.filter((s) => plays.has(s.key));
      break;
    case "library": {
      const lib = await loaders.library(fresh);
      source = lib.tracks.map(([title, artist, , album]) => ({
        key: keyOf(artist, title),
        title,
        artist,
        album: lib.albums[album] ?? null,
        durationMs: null,
        uri: null,
      }));
      break;
    }
  }
  const seen = new Set<string>();
  let songs = source.filter((s) => !seen.has(s.key) && !!seen.add(s.key));

  // 4. The filters that need no length.
  const memberOf = new Map<string, Set<string>>();
  const members = async (f: Extract<Filter, { type: "playlist" | "liked" }>): Promise<Set<string>> => {
    const k = f.type === "liked" ? "liked" : `pl:${resolved.get(f.name)}`;
    if (!memberOf.has(k)) {
      const rows = f.type === "liked" ? await liked() : await playlistTracks(resolved.get(f.name)!);
      memberOf.set(k, new Set(rows.map((t) => keyOf(t.artist, t.title))));
    }
    return memberOf.get(k)!;
  };
  const countIn = (key: string, f: Extract<Filter, { type: "plays" }>): number => {
    const [lo, hi] = windowOf(f, offsetMin);
    const ctx = f.context ? matchForm(f.context) : null;
    let n = 0;
    for (const [minute, label] of plays.get(key) ?? []) {
      if (minute < lo || minute >= hi) continue;
      if (ctx !== null && (label === null || !matchForm(label).includes(ctx))) continue;
      n++;
    }
    return n;
  };
  const firstLast = (key: string): [number, number] | null => {
    const list = plays.get(key);
    if (!list?.length) return null;
    let first = Infinity;
    let last = -Infinity;
    for (const [m] of list) {
      if (m < first) first = m;
      if (m > last) last = m;
    }
    return [first, last];
  };

  for (const f of rule.filters) {
    if (f.type === "duration") continue;
    if (f.type === "playlist" || f.type === "liked") {
      const set = await members(f);
      songs = songs.filter((s) => set.has(s.key) === f.in);
    } else if (f.type === "text") {
      const v = matchForm(f.value);
      songs = songs.filter((s) => {
        const field = f.field === "title" ? s.title : f.field === "artist" ? s.artist : (s.album ?? "");
        return matchForm(field).includes(v) === (f.match === "contains");
      });
    } else if (f.type === "plays") {
      songs = songs.filter((s) => {
        const n = countIn(s.key, f);
        return (f.min === undefined || n >= f.min) && (f.max === undefined || n <= f.max);
      });
    } else {
      const [lo, hi] = windowOf(f, offsetMin);
      songs = songs.filter((s) => {
        const fl = firstLast(s.key);
        if (!fl) return false;
        const at = f.type === "first_played" ? fl[0] : fl[1];
        return at >= lo && at < hi;
      });
    }
  }

  // 5. Lengths, when the rule filters or sorts on them: the source row's, the history payload's,
  //    then the identity probe for the rest, within the cap.
  const lengthFilters = rule.filters.filter((f): f is Extract<Filter, { type: "duration" }> => f.type === "duration");
  if (lengthFilters.length || rule.sort?.by === "duration") {
    let unknown = songs.filter((s) => !s.durationMs);
    if (unknown.length && !history) {
      const h = await loaders.history(fresh);
      h.tracks.forEach(([title, artist, , , ms]) => {
        if (ms) historyLength.set(keyOf(artist, title), ms);
      });
    }
    for (const s of unknown) s.durationMs = historyLength.get(s.key) ?? null;
    unknown = unknown.filter((s) => !s.durationMs);
    if (unknown.length > probeCap) {
      throw new Refusal(
        "Too many songs to check lengths for. Narrow it to a playlist, Liked Songs or your history first, or add another filter.",
      );
    }
    await fillFromProbe(loaders, unknown);
    for (const f of lengthFilters) {
      songs = songs.filter(
        (s) =>
          s.durationMs !== null &&
          (f.min_seconds === undefined || s.durationMs >= f.min_seconds * 1000) &&
          (f.max_seconds === undefined || s.durationMs <= f.max_seconds * 1000),
      );
    }
  }

  // 6. Sort (stable; songs without a value last), then the limit.
  const playsFilter = rule.filters.find((f): f is Extract<Filter, { type: "plays" }> => f.type === "plays");
  const playCount = (s: Song): number | null =>
    history ? (playsFilter ? countIn(s.key, playsFilter) : (plays.get(s.key)?.length ?? 0)) : null;
  if (rule.sort) {
    const { by, order } = rule.sort;
    const value = (s: Song): number | string | null => {
      switch (by) {
        case "plays":
          return playCount(s);
        case "first_played":
          return firstLast(s.key)?.[0] ?? null;
        case "last_played":
          return firstLast(s.key)?.[1] ?? null;
        case "duration":
          return s.durationMs;
        case "title":
          return s.title.toLowerCase();
        case "artist":
          return s.artist.toLowerCase();
      }
    };
    const dir = order === "asc" ? 1 : -1;
    songs = songs
      .map((s, i) => ({ s, i, v: value(s) }))
      .sort((a, b) => {
        if (a.v === null || b.v === null) return a.v === b.v ? a.i - b.i : a.v === null ? 1 : -1;
        const c = typeof a.v === "string" ? a.v.localeCompare(b.v as string) : a.v - (b.v as number);
        return c !== 0 ? dir * c : a.i - b.i;
      })
      .map((x) => x.s);
  }
  const picked = songs.slice(0, rule.limit);

  // 7. A uri for every picked song (payload songs carry none). A picked song left without one is
  //    reported as `missed` (runRule reruns over fresh payloads) and is out of the count, so the
  //    count never holds a picked song Create would not add.
  await fillFromProbe(loaders, picked.filter((s) => !s.uri));
  const out = picked.filter((s): s is Song & { uri: string } => !!s.uri);
  const missed = picked.length - out.length;
  return {
    missed,
    result: {
      ok: true,
      count: songs.length - missed,
      rows: out.map((s) => ({
        title: s.title,
        artist: s.artist,
        album: s.album,
        durationMs: s.durationMs,
        plays: playCount(s),
        uri: s.uri,
      })),
      uris: out.map((s) => s.uri),
      playlistNames,
    },
  };
}

/** Fill a uri and a length onto each song from its identity's `tracks` rows. */
async function fillFromProbe(loaders: DescribeLoaders, songs: Song[]): Promise<void> {
  if (!songs.length) return;
  const rows = await loaders.tracksByIdentity(songs.map((s) => ({ artist: s.artist, name: s.title })));
  const byKey = new Map<string, DescribeTrackRow[]>();
  for (const r of rows) {
    const k = keyOf(r.artist, r.title);
    byKey.set(k, [...(byKey.get(k) ?? []), r]);
  }
  for (const s of songs) {
    const hits = byKey.get(s.key) ?? [];
    s.uri ??= hits.find((h) => h.uri)?.uri ?? null;
    s.durationMs ||= hits.find((h) => h.durationMs)?.durationMs ?? null;
  }
}
