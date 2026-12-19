// A seeded synthetic listening history for measuring the history payloads (lane 71488, P3; lane 71479's
// PLAN_LANES.md "71488"): how big each monthly segment and the catalog segment are against the Data
// Cache's 2 MiB item limit, next to the single history body they replace.
//
// No production data. Every name, track id, playlist and art URL comes from the seed. The shape is fitted
// to the owner's history as docs/multi-user/01d-search.md measured it on the Oct 14 backup (§2.1, §3.1,
// O3): plays per month, identities first played per month, the identities a month repeats, the catalog
// rows, the skipped rows (stored but not served), art URLs `https://i.scdn.co/image/` + 40 hex characters,
// and a share of Han-script names (the item check counts UTF-16 units, the raw body UTF-8 bytes).
//
// The writer runs the app's own writers against whatever store it is handed; the test harness hands it
// the throwaway file tests/setup.ts points the app at (tests/lane71488-segment-sizes.test.ts):
//   - context names through the store's recordContexts, real plays through its recordPlays (the
//     harvest's writer: it upserts the tracks, rules skipped and listened_ms, counts the segments);
//   - catalog rows as scripts/backfill-scan.mjs inserts them, each batch closed by the count step
//     (segCountStmts from import-tail.mjs), after their tracks rows as the library scan leaves them.
import { gzipSync } from "node:zlib";
import { segCountStmts } from "./import-tail.mjs";

/** Next 16.2.6 stores no Data Cache item whose JSON.stringify(...).length is over this
 *  (node_modules/next/dist/server/lib/incremental-cache/index.js:471-473). */
export const DATA_CACHE_ITEM_LIMIT = 2 * 1024 * 1024;
/** Vercel's response cap, "4.5 MB" (https://vercel.com/docs/functions/limitations, quoted in 01d §3.2),
 *  read as 4,500,000 bytes, the smaller of its two readings. Over it a function answers 413. */
export const RESPONSE_CAP = 4_500_000;
/** userCache's TTL for the history wrappers (db.ts FROZEN_TTL_S); a digit count in the item. */
export const HISTORY_TTL_S = 86_400;

export const ART_PREFIX = "https://i.scdn.co/image/";
const CATALOG_SENTINEL = "2026-05-30T00:00:00.000Z"; // scripts/backfill-scan.mjs's SENTINEL

/** The item Next stores for an unstable_cache result: userCache's `{ o: uid, v }` stamp, JSON-encoded
 *  into `data.body`, inside the FETCH wrapper, measured as Next measures it (UTF-16 code units). From
 *  unstable-cache.js:17-33 (cacheNewResult) and incremental-cache/index.js:472. */
export function dataCacheItemSize(uid, value, revalidate = HISTORY_TTL_S) {
  const data = {
    kind: "FETCH",
    data: { headers: {}, body: JSON.stringify({ o: uid, v: value }), status: 200, url: "" },
    revalidate,
  };
  return JSON.stringify(data).length;
}

/** A served body's raw UTF-8 bytes and its gzip at level 6. */
export function wireSizes(json) {
  return { raw: Buffer.byteLength(json), gzip: gzipSync(json, { level: 6 }).length };
}

// ── The seeded generator ───────────────────────────────────────────────────────────────────

/** mulberry32: a small seeded PRNG, uniform on [0, 1). */
export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SYLLABLES = ["ka", "lo", "mi", "ra", "ne", "to", "su", "vi", "an", "el", "or", "is", "du", "be", "fa", "go",
  "ha", "ju", "ke", "li", "mo", "na", "pe", "qu", "ri", "sa", "te", "un", "wa", "yo", "ze", "ch", "st", "br"];
const COMMON_ALBUMS = ["Greatest Hits", "Live", "Singles", "Deluxe Edition", "Remixes", "Acoustic"];
const B62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const HEX = "0123456789abcdef";

function words(r, min, max) {
  const n = min + Math.floor(r() * (max - min + 1));
  const out = [];
  for (let i = 0; i < n; i++) {
    const k = 1 + Math.floor(r() * 3);
    let w = "";
    for (let j = 0; j < k; j++) w += SYLLABLES[Math.floor(r() * SYLLABLES.length)];
    out.push(w[0].toUpperCase() + w.slice(1));
  }
  return out.join(" ");
}

function han(r, min, max) {
  const n = min + Math.floor(r() * (max - min + 1));
  let s = "";
  for (let i = 0; i < n; i++) s += String.fromCharCode(0x4e00 + Math.floor(r() * 0x51a5));
  return s;
}

const pickOf = (r, xs) => xs[Math.floor(r() * xs.length)];

/** `n` distinct items of `pool`, each item's chance weighted by its `w` (Efraimidis-Spirakis keys). */
function weightedSample(r, pool, n) {
  if (n >= pool.length) return [...pool];
  return pool
    .map((x) => ({ x, k: Math.pow(r(), 1 / x.w) }))
    .sort((a, b) => b.k - a.k)
    .slice(0, n)
    .map((e) => e.x);
}

/**
 * The history a spec describes, every random choice from `seed`:
 *   { months: [{ seg, plays, distinct, fresh, skipped, days? }], catalog?: { rows, identities, shared },
 *     contexts, contextShare, hanShare, newAlbumShare, lengths? }
 * A month's `plays` are its served (not skipped) plays over `distinct` identities, `fresh` of them first
 * played that month; `skipped` more rows are stored and ruled skipped by their gap; `days` (default: the
 * month's length) is how many days from the 1st it spans. The catalog holds `rows` backfill plays over
 * `identities` identities, `shared` of which a real play also has (same name and artist, another id).
 * Returns { contexts, catalog: [{ track }], plays: PlayRecord[] in timeline order, counts }.
 */
export function generateHistory(spec, seed = 71488) {
  const rPlays = rng(seed);
  const rNames = rng(seed + 1);
  const rCat = rng(seed + 2);
  const usedIds = new Set();
  const usedKeys = new Set();
  const id = (r) => {
    for (;;) {
      let s = "";
      for (let i = 0; i < 22; i++) s += B62[Math.floor(r() * 62)];
      if (!usedIds.has(s)) return usedIds.add(s), s;
    }
  };
  const art = (r) => {
    let s = ART_PREFIX;
    for (let i = 0; i < 40; i++) s += HEX[Math.floor(r() * 16)];
    return s;
  };

  // Word counts (Latin names) and character counts (Han names), [min, max], fitted in lane 71488's REPORT.md.
  const L = { name: [1, 5], artist: [1, 3], album: [2, 5], hanName: [2, 7], hanArtist: [2, 5], hanAlbum: [3, 8], ...spec.lengths };
  const artists = []; // { name, han, albums: [] }
  const newAlbum = (r, artist) => {
    const name = r() < 0.04 ? pickOf(r, COMMON_ALBUMS) : artist.han ? han(r, ...L.hanAlbum) : words(r, ...L.album);
    const a = { name, image: art(r) };
    artist.albums.push(a);
    return a;
  };
  /** A new song: a new identity (name + artist unseen), on an old or a new artist and album. */
  const newTrack = (r) => {
    for (;;) {
      let artist;
      if (artists.length > 0 && r() < 0.6) artist = artists[Math.floor(Math.pow(r(), 2) * artists.length)];
      else {
        const isHan = r() < (spec.hanShare ?? 0);
        artist = { name: isHan ? han(r, ...L.hanArtist) : words(r, ...L.artist), han: isHan, albums: [] };
        artists.push(artist);
      }
      const name = artist.han ? han(r, ...L.hanName) : words(r, ...L.name);
      const key = `${artist.name.toLowerCase()}\n${name.toLowerCase()}`;
      if (usedKeys.has(key)) continue;
      usedKeys.add(key);
      const album =
        artist.albums.length > 0 && r() >= (spec.newAlbumShare ?? 0.8) ? pickOf(r, artist.albums) : newAlbum(r, artist);
      return {
        id: id(r),
        name,
        artist: artist.name,
        album: album.name,
        albumImage: album.image,
        durationMs: 120_000 + Math.floor(r() * 240_000),
        w: Math.pow(r(), 3) + 0.001,
      };
    }
  };

  const contexts = [];
  for (let i = 0; i < (spec.contexts ?? 0); i++) {
    const isHan = rNames() < (spec.hanShare ?? 0);
    contexts.push({ uri: `spotify:playlist:${id(rNames)}`, name: isHan ? han(rNames, 2, 6) : words(rNames, 1, 3), type: "playlist" });
  }
  const ctxW = contexts.map((_, i) => 1 / (i + 1));
  const ctxTotal = ctxW.reduce((a, b) => a + b, 0);
  const pickContext = (r) => {
    if (contexts.length === 0 || r() >= (spec.contextShare ?? 0.7)) return null;
    let x = r() * ctxTotal;
    for (let i = 0; i < contexts.length; i++) if ((x -= ctxW[i]) <= 0) return contexts[i];
    return contexts[contexts.length - 1];
  };

  const real = []; // every real identity so far
  const plays = [];
  const counts = { months: [], catalogRows: 0, catalogIdentities: 0, realIdentities: 0 };
  for (const m of spec.months) {
    const fresh = [];
    for (let i = 0; i < m.fresh; i++) fresh.push(newTrack(rPlays));
    const set = [...fresh, ...weightedSample(rPlays, real, m.distinct - m.fresh)];
    real.push(...fresh);
    // Each identity of the month once, the rest of the month's plays by weight, then the skipped rows.
    const seq = set.map((t) => ({ t, skip: false }));
    const total = set.reduce((a, t) => a + t.w, 0);
    for (let i = set.length; i < m.plays; i++) {
      let x = rPlays() * total;
      let t = set[set.length - 1];
      for (const c of set) if ((x -= c.w) <= 0) { t = c; break; }
      seq.push({ t, skip: false });
    }
    for (let i = 0; i < m.skipped; i++) seq.push({ t: pickOf(rPlays, set), skip: true });
    for (let i = seq.length - 1; i > 0; i--) {
      const j = Math.floor(rPlays() * (i + 1));
      [seq[i], seq[j]] = [seq[j], seq[i]];
    }
    // The timeline: an even share a day, from a random hour, END stamps (C1). A served play ran its whole
    // length since the previous one ended; a skipped one ran under 30% of it; a 15-minute break (over the
    // 10-minute cap) every 15 plays when the day has room.
    const [y, mo] = m.seg.split("-").map(Number);
    const monthStart = Date.UTC(y, mo - 1, 1);
    const monthEnd = Date.UTC(y, mo, 1);
    const days = m.days ?? Math.round((monthEnd - monthStart) / 86_400_000);
    let at = 0;
    let k = 0;
    for (let d = 0; d < days; d++) {
      const n = Math.floor(((d + 1) * seq.length) / days) - Math.floor((d * seq.length) / days);
      const need = n * 250_000 + Math.floor(n / 15) * 900_000;
      const room = Math.max(0, 86_400_000 - need);
      at = Math.max(at + 60_000, monthStart + d * 86_400_000 + Math.floor(rPlays() * room));
      const breaks = need <= 86_400_000;
      for (let i = 0; i < n; i++, k++) {
        const opens = i === 0 || (breaks && i % 15 === 0);
        // A session's first play ran its whole length by the rule (its gap is over the cap), so a skipped
        // row never opens one: it trades places with the next served play.
        if (opens && seq[k].skip) {
          const j = seq.findIndex((e, x) => x > k && !e.skip);
          if (j > 0) [seq[k], seq[j]] = [seq[j], seq[k]];
        }
        const { t, skip } = seq[k];
        if (breaks && i > 0 && i % 15 === 0) at += 900_000;
        at += skip ? 5_000 + Math.floor(rPlays() * 0.25 * t.durationMs) : t.durationMs;
        const ctx = pickContext(rPlays);
        plays.push({
          trackId: t.id,
          name: t.name,
          artist: t.artist,
          uri: `spotify:track:${t.id}`,
          album: t.album,
          albumImage: t.albumImage,
          durationMs: t.durationMs,
          playedAt: new Date(at).toISOString(),
          contextType: ctx ? ctx.type : null,
          contextUri: ctx ? ctx.uri : null,
        });
      }
    }
    if (at >= monthEnd) throw new Error(`fixture month ${m.seg} overflows into the next month`);
    counts.months.push({ seg: m.seg, served: m.plays, stored: m.plays + m.skipped, distinct: set.length });
  }
  counts.realIdentities = real.length;

  const catalog = [];
  if (spec.catalog) {
    const c = spec.catalog;
    const own = [];
    for (let i = 0; i < c.identities - c.shared; i++) own.push(newTrack(rCat));
    // A shared identity: a real song's name and artist under another id and its own album.
    for (const t of weightedSample(rCat, real, c.shared)) {
      const image = art(rCat);
      own.push({ ...t, id: id(rCat), albumImage: image, durationMs: 120_000 + Math.floor(rCat() * 240_000) });
    }
    for (const t of own) catalog.push({ track: t });
    // The rows past the identities: another id of a catalog song (same name, artist and album).
    for (let i = own.length; i < c.rows; i++) catalog.push({ track: { ...pickOf(rCat, own), id: id(rCat) } });
    counts.catalogRows = catalog.length;
    counts.catalogIdentities = own.length;
  }
  return { contexts, catalog, plays, counts };
}

// ── The measured scenarios (lane 71488's REPORT.md holds their sizes) ──────────────────────
// R0 is fitted to 01d's Oct 14 counts: served plays per month (O3's table, October +1 for 01d's 21,559 total),
// first plays per month (§3.1: June 1,900, July 934, August 780, September 404, October the rest of 4,187 real
// identities), 481 skipped rows (22,040 stored - 21,559 served), 7,529 catalog rows over 7,427 identities, 256
// identities in both (4,187 + 7,427 - 11,358). hanShare and newAlbumShare were fitted so R0's single body (in
// Oct 14's shape) comes within 5% of the 1,791,138 bytes 01d measured.
const BASE = { contexts: 111, contextShare: 0.7, hanShare: 0.25, newAlbumShare: 0.72 };
const R0_MONTHS = [
  { seg: "2026-06", plays: 3459, distinct: 1950, fresh: 1900, skipped: 119 },
  { seg: "2026-07", plays: 2879, distinct: 1570, fresh: 934, skipped: 99 },
  { seg: "2026-08", plays: 3632, distinct: 1820, fresh: 780, skipped: 125 },
  { seg: "2026-09", plays: 2692, distinct: 1390, fresh: 404, skipped: 92 },
  { seg: "2026-10", plays: 1368, distinct: 826, fresh: 169, skipped: 46, days: 14 },
];
const R0_CATALOG = { rows: 7529, identities: 7427, shared: 256 };
const I_MONTHS = Array.from({ length: 60 }, (_, m) => ({
  seg: `${2021 + Math.floor((11 + m) / 12)}-${String(((11 + m) % 12) + 1).padStart(2, "0")}`,
  plays: 1517,
  distinct: 800,
  fresh: Math.round(400 * Math.pow(0.977, m)),
  skipped: 50,
}));

export const SCENARIOS = {
  R0: { ...BASE, months: R0_MONTHS, catalog: R0_CATALOG },
  // R0 and two more months at ~3,000 plays: the projected size in December.
  R1: {
    ...BASE,
    months: [
      ...R0_MONTHS,
      { seg: "2026-11", plays: 3000, distinct: 1500, fresh: 450, skipped: 100 },
      { seg: "2026-12", plays: 3000, distinct: 1500, fresh: 400, skipped: 100 },
    ],
    catalog: R0_CATALOG,
  },
  // 100 plays a day for a month, with June 2026's variety (the owner's most varied month: 1,900 songs).
  H: { ...BASE, months: [{ seg: "2026-12", plays: 3100, distinct: 1950, fresh: 1950, skipped: 100 }] },
  // A five-year import: 60 months of 1,517 plays (91,020) and R0's catalog.
  I: { ...BASE, months: I_MONTHS, catalog: R0_CATALOG },
  // Codex review item 16: a dense month (300 plays a day, every one a song never played before) and a catalog
  // near the limit (14,000 rows of R0's shape).
  D: { ...BASE, months: [{ seg: "2026-12", plays: 9300, distinct: 9300, fresh: 9300, skipped: 0 }] },
  C14: { ...BASE, months: [], catalog: { rows: 14000, identities: 13810, shared: 0 } },
};

// ── The writer ─────────────────────────────────────────────────────────────────────────────

/**
 * Writes a generated history through the app's writers: `store` is a UserStore (forUser), `client` a
 * libSQL client on the same database (for the catalog rows, as backfill-scan.mjs writes them).
 * Real plays go to recordPlays in timeline order, `batch` at a time.
 */
export async function writeHistory(store, client, hist, { batch = 500 } = {}) {
  if (hist.contexts.length > 0) await store.recordContexts(hist.contexts);
  for (let i = 0; i < hist.catalog.length; i += batch) {
    const chunk = hist.catalog.slice(i, i + batch);
    const stmts = [];
    for (const { track: t } of chunk) {
      stmts.push({
        sql: `INSERT OR IGNORE INTO tracks (id, name, artist, uri, album, album_image, duration_ms) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        args: [t.id, t.name, t.artist, `spotify:track:${t.id}`, t.album, t.albumImage, t.durationMs],
      });
    }
    for (const { track: t } of chunk) {
      stmts.push({
        sql: `INSERT OR IGNORE INTO plays (track_id, played_at, context_type, context_uri, ctx_orphan)
              VALUES (?, ?, 'backfill', NULL, 0)`,
        args: [t.id, CATALOG_SENTINEL],
      });
    }
    await client.batch([...stmts, ...segCountStmts()], "write");
  }
  for (let i = 0; i < hist.plays.length; i += batch) await store.recordPlays(hist.plays.slice(i, i + batch));
}
