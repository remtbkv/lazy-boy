// Home's built search set as one browser record (lane 71793, lane 71782's C4). After the network pair builds the
// set, den-home stores it here at idle, beside the two halves' bodies (search-cache.ts, kind "set"); a repeat
// visit's mount reads it back and searches at once, where it otherwise parsed the library and every history
// segment, merged the segments and built the set before the first query could be answered. Search only, as the
// stored halves are: the day list still waits for the network (den-home.tsx, `history`). No React, no browser API.
//
// The body: the uid (`u`, checked by readStored as for every stored body), whether the set knows plays (`k`, den-home's
// playsKnown), four interned string tables, and one tuple per entry in the set's own order:
//   [name, artist, fn, fa, image, album, playlists, plays]
// where image and album index their tables (-1 for none), playlists is a list of indexes, and plays is flat:
// minute, source index (-1 for none), minute, source index, ... newest first. The entry's key is rebuilt as
// buildEntries makes it. fn and fa are stored so a read needs no Han fold (SEARCH_SET_SHAPE moves with han-fold.ts).

export type SetEntry = {
  key: string;
  name: string;
  artist: string;
  image: string | null;
  album: string | null;
  playlists: string[];
  plays: { minute: number; source: string | null }[];
  fn: string;
  fa: string;
};

type Tuple = [string, string, string, string, number, number, number[], number[]];
export type SetBody = {
  u: string;
  k: boolean;
  images: string[];
  albums: string[];
  playlists: string[];
  sources: string[];
  e: Tuple[];
};

function interner() {
  const values: string[] = [];
  const at = new Map<string, number>();
  return {
    values,
    put(v: string | null): number {
      if (v === null) return -1;
      let i = at.get(v);
      if (i === undefined) {
        i = values.length;
        at.set(v, i);
        values.push(v);
      }
      return i;
    },
  };
}

/** The record's body for `entries` (in their order). */
export function setBody(uid: string, entries: SetEntry[], playsKnown: boolean): SetBody {
  const images = interner();
  const albums = interner();
  const playlists = interner();
  const sources = interner();
  const e: Tuple[] = entries.map((x) => {
    const plays: number[] = [];
    for (const p of x.plays) plays.push(p.minute, sources.put(p.source));
    return [x.name, x.artist, x.fn, x.fa, images.put(x.image), albums.put(x.album), x.playlists.map((p) => playlists.put(p)), plays];
  });
  return { u: uid, k: playsKnown, images: images.values, albums: albums.values, playlists: playlists.values, sources: sources.values, e };
}

/** A body this build can read: the tables are strings, and every tuple has its eight slots with each index inside its
 *  table. Whose body it is, is readStored's check (bodyIsFor). */
export function setOk(d: unknown): boolean {
  const b = d as Partial<SetBody> | null;
  if (!b || typeof b !== "object" || typeof b.k !== "boolean" || !Array.isArray(b.e)) return false;
  const strings = (a: unknown): a is string[] => Array.isArray(a) && a.every((x) => typeof x === "string");
  if (!strings(b.images) || !strings(b.albums) || !strings(b.playlists) || !strings(b.sources)) return false;
  const idx = (i: unknown, len: number) => Number.isInteger(i) && (i as number) >= -1 && (i as number) < len;
  const nImg = b.images.length;
  const nAlb = b.albums.length;
  const nPl = b.playlists.length;
  const nSrc = b.sources.length;
  return b.e.every(
    (t) =>
      Array.isArray(t) &&
      t.length === 8 &&
      typeof t[0] === "string" &&
      typeof t[1] === "string" &&
      typeof t[2] === "string" &&
      typeof t[3] === "string" &&
      idx(t[4], nImg) &&
      idx(t[5], nAlb) &&
      Array.isArray(t[6]) &&
      t[6].every((p) => Number.isInteger(p) && p >= 0 && p < nPl) &&
      Array.isArray(t[7]) &&
      t[7].length % 2 === 0 &&
      t[7].every((v, i) => (i % 2 === 0 ? Number.isInteger(v) : idx(v, nSrc))),
  );
}

/** The entries a body holds, as buildEntries made them. */
export function entriesFromSet(b: SetBody): SetEntry[] {
  const pick = (table: string[], i: number) => (i >= 0 ? (table[i] ?? null) : null);
  return b.e.map(([name, artist, fn, fa, img, alb, pls, flat]) => {
    const plays: SetEntry["plays"] = [];
    for (let i = 0; i < flat.length; i += 2) plays.push({ minute: flat[i], source: pick(b.sources, flat[i + 1]) });
    return {
      key: `${artist.toLowerCase()}\n${name.toLowerCase()}`,
      name,
      artist,
      image: pick(b.images, img),
      album: pick(b.albums, alb),
      playlists: pls.map((p) => b.playlists[p]),
      plays,
      fn,
      fa,
    };
  });
}
