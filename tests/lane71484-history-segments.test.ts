// Lane 71484, P3 (lane 71479's PLAN_LANES.md, "71484 P3: the client's segment modules"): the monthly history
// segments' wire types, the merge into today's HistoryPayload, the fetch plan against the manifest, lazy
// buildDay, and the browser copy kept per segment. Known answers on fixture F1 (tests/fixtures/history-f1.ts and
// history-f1-segments.ts) and on a 1,000-play seeded random history (seed 71484). Pure modules, no store.
import { describe, expect, it } from "vitest";
import { buildEntries } from "@/app/(app)/home/den-home";
import { buildDay, buildDays, type HistoryPayload } from "@/lib/history-days";
import {
  SEGMENT_CATALOG,
  mergeSegments,
  planSegmentFetch,
  segmentOfMinute,
  type HistoryManifest,
  type HistorySegment,
  type StoredSegment,
} from "@/lib/history-segments";
import {
  dropUnlistedSegments,
  historyOk,
  libraryOk,
  readStoredCopy,
  segmentOk,
  slotFor,
  writeStored,
  type SearchKV,
  type Slot,
} from "@/lib/search-cache";
import { HISTORY_INDEX_SHAPE, HISTORY_SEGMENT_SHAPE, LIBRARY_INDEX_SHAPE } from "@/lib/search-shape";
import { F1_CATALOG, F1_PLAYS, F1_TRACKS, f1Play } from "./fixtures/history-f1";
import { F1_SEGMENT_BODIES, F1_SINGLE_BODY, f1Segment, type F1Segment } from "./fixtures/history-f1-segments";

const UID = "aaaaaaaaaaaa";
const EPOCH = "7";
// readStoredCopy's body, or null (the copy's ETag is not what these cases check).
const readBody = async <T>(kv: SearchKV, slot: Slot, ok: (d: unknown) => boolean): Promise<T | null> =>
  (await readStoredCopy<T>(kv, slot, ok))?.body ?? null;

const VERSIONS: Record<F1Segment, number> = { "2026-11": 3, "2026-10": 2, catalog: 1 };
const seg = (s: F1Segment, n?: number): HistorySegment =>
  f1Segment(s, UID, `${EPOCH}.${VERSIONS[s]}`, n) as HistorySegment;
const F1_SEGMENTS = (): HistorySegment[] => [seg("2026-11"), seg("2026-10"), seg(SEGMENT_CATALOG as F1Segment)];
const SINGLE = (): HistoryPayload => JSON.parse(F1_SINGLE_BODY) as HistoryPayload;
const minuteOf = (iso: string) => Math.floor(Date.parse(iso) / 60000);
const OFFSETS = [-240, 0, 540];

/** A merged play with its slots resolved: [track name, minute, source name, catalog, listenedS]. */
function resolved(h: HistoryPayload) {
  return h.plays.map((p) => [h.tracks[p[0]]?.[0], p[1], p[2] >= 0 ? h.sources[p[2]] : null, ...p.slice(3)]);
}
/** Each play's track row resolved through the payload's tables. */
function resolvedTracks(h: HistoryPayload) {
  return h.plays.map(([t]) => {
    const [name, artist, img, alb, durationMs] = h.tracks[t];
    return { name, artist, albumImage: img >= 0 ? h.images[img] : null, album: alb >= 0 ? h.albums[alb] : null, durationMs };
  });
}

describe("the fixture against F1's plays", () => {
  it("holds the table's byte counts and the minutes of F1's played_at stamps", () => {
    const bytes = (s: string) => Buffer.byteLength(s, "utf8");
    expect([bytes(F1_SEGMENT_BODIES["2026-10"]), bytes(F1_SEGMENT_BODIES["2026-11"]), bytes(F1_SEGMENT_BODIES.catalog)]).toEqual([239, 216, 121]);
    expect(bytes(F1_SINGLE_BODY)).toBe(369);
    const m = JSON.parse(F1_SEGMENT_BODIES["2026-11"]).plays.map((p: number[]) => p[1]);
    expect(m).toEqual(["p6", "p5", "p3"].map((l) => minuteOf(f1Play(l as "p6").playedAt)));
    const o = JSON.parse(F1_SEGMENT_BODIES["2026-10"]).plays.map((p: number[]) => p[1]);
    expect(o).toEqual(["p2", "p1"].map((l) => minuteOf(f1Play(l as "p2").playedAt)));
    expect(JSON.parse(F1_SEGMENT_BODIES.catalog).plays[0][1]).toBe(minuteOf(F1_CATALOG.playedAt));
  });
});

describe("constants and segmentOfMinute", () => {
  it("names the catalog segment and the segment shape", () => {
    expect(SEGMENT_CATALOG).toBe("catalog");
    expect(HISTORY_SEGMENT_SHAPE).toBe("s1");
    // The single body's token was unchanged by P3: an old tab's record stays its own slot. Lane 72733 moves it to v4,
    // as the single body now carries each real play's listened seconds (review of lane 72720, item 2).
    expect(HISTORY_INDEX_SHAPE).toBe("v4");
  });
  it("answers the UTC month of a minute", () => {
    expect(segmentOfMinute(29891532)).toBe("2026-11");
    for (const p of F1_PLAYS) expect(segmentOfMinute(minuteOf(p.playedAt))).toBe(p.playedAt.slice(0, 7));
    const nov1 = minuteOf("2026-11-01T00:00:00.000Z");
    expect(segmentOfMinute(nov1)).toBe("2026-11");
    expect(segmentOfMinute(nov1 - 1)).toBe("2026-10");
    expect(segmentOfMinute(minuteOf("2027-01-01T00:00:00.000Z") - 1)).toBe("2026-12");
  });
});

describe("mergeSegments on F1's three bodies", () => {
  it("orders the plays p6, p5, p3, p2, p1, k1 with the widened slots", () => {
    const merged = mergeSegments(F1_SEGMENTS());
    expect(resolved(merged)).toEqual([
      ["Song A", 29912280, null, 0, 200],
      ["Song C", 29891532, null, 0, 600],
      ["Song A", 29891520, null, 0, 200],
      ["Song B", 29891513, null, 0, 180],
      ["Song A", 29891510, null, 0, 200],
      ["Song K", 29668320, "backfill", 1],
    ]);
    // A month play carries five slots, a catalog play four.
    expect(merged.plays.map((p) => p.length)).toEqual([5, 5, 5, 5, 5, 4]);
  });

  it("resolves every play's track row to F1's names, art, album and duration", () => {
    const merged = mergeSegments(F1_SEGMENTS());
    const labels = ["p6", "p5", "p3", "p2", "p1"] as const;
    const want = [...labels.map((l) => F1_TRACKS[f1Play(l).track]), F1_TRACKS.tK].map((t) => ({
      name: t.name,
      artist: t.artist,
      albumImage: t.albumImage,
      album: t.album,
      durationMs: t.durationMs ?? 0,
    }));
    expect(resolvedTracks(merged)).toEqual(want);
  });

  it("re-interns into the single body's tables, whatever order the segments arrive in", () => {
    const single = SINGLE();
    for (const order of [F1_SEGMENTS(), [...F1_SEGMENTS()].reverse(), [seg("2026-10"), seg("catalog"), seg("2026-11")]]) {
      const merged = mergeSegments(order);
      expect(merged.images).toEqual(single.images);
      expect(merged.albums).toEqual(single.albums);
      expect(merged.sources).toEqual(single.sources);
      expect(merged.tracks).toEqual(single.tracks);
      expect(merged.plays.map((p) => [p[0], p[1], p[2], p[3] === 1 ? 1 : 0])).toEqual(
        single.plays.map((p) => [p[0], p[1], p[2], p[3] === 1 ? 1 : 0]),
      );
    }
  });

  it("gives buildEntries and buildDays the same answers as today's single body", () => {
    const merged = mergeSegments(F1_SEGMENTS());
    const single = SINGLE();
    // The single body carries no seconds listened, so it files a play by its end; the segments file it by its
    // start (lane 72720, call 2 A), which moves p3 (ended 00:00:30Z after 200 s) to 2026-10-31 at offset 0. With
    // the segments' seconds copied onto the single body's plays (the same plays in the same order, case above),
    // the entries and the days agree.
    const timed: HistoryPayload = { ...single, plays: single.plays.map((p, i) => [p[0], p[1], p[2], p[3], merged.plays[i][4]]) };
    expect(buildEntries(null, merged)).toEqual(buildEntries(null, timed));
    for (const off of OFFSETS) expect(buildDays(merged, off)).toEqual(buildDays(timed, off));
    expect(buildDays(merged, 0).playRows.get("2026-10-31")!.map((r) => r.lastPlayed)[0]).toBe("2026-11-01T00:00:00.000Z");
    expect(buildDays(single, 0).playRows.get("2026-11-01")!.map((r) => r.lastPlayed)).toContain("2026-11-01T00:00:00.000Z");
  });

  it("keeps a month play before a catalog play of the same minute, and each segment's own order", () => {
    const month: HistorySegment = {
      v: "7.1", u: UID, seg: "2026-05", n: 2, images: [], albums: [], sources: ["Mix"],
      tracks: [["Song M", "Artist 9", -1, -1, 1000], ["Song N", "Artist 9", -1, -1, 1000]],
      plays: [[1, 29668320, 0, 1], [0, 29668320, -1, 1]],
    };
    const cat = seg("catalog");
    const merged = mergeSegments([cat, month]);
    expect(resolved(merged)).toEqual([
      ["Song N", 29668320, "Mix", 0, 1],
      ["Song M", 29668320, null, 0, 1],
      ["Song K", 29668320, "backfill", 1],
    ]);
  });

  it("merges nothing into an empty payload", () => {
    expect(mergeSegments([])).toEqual({ images: [], albums: [], sources: [], tracks: [], plays: [] });
  });
});

describe("buildDay equals buildDays for every day", () => {
  function expectSame(h: HistoryPayload, off: number, extraDays: string[] = []) {
    const all = buildDays(h, off);
    const days = new Set([...all.rows.keys(), ...all.playRows.keys(), ...extraDays]);
    expect(days.size).toBeGreaterThan(0);
    for (const day of days) {
      const one = buildDay(h, day, off);
      expect({ day, ...one }).toEqual({ day, rows: all.rows.get(day) ?? [], playRows: all.playRows.get(day) ?? [] });
    }
  }

  it("on F1's merged payload and single body at -240, 0 and +540", () => {
    for (const h of [mergeSegments(F1_SEGMENTS()), SINGLE()]) {
      for (const off of OFFSETS) expectSame(h, off, ["2026-05-29", "2026-05-30", "2026-11-16", "2026-10-30"]);
    }
  });

  it("at -240: 2026-10-31 spans both UTC segments, grouped A (2), C (1), B (1); p4 and p7 nowhere", () => {
    const merged = mergeSegments(F1_SEGMENTS());
    const d = buildDay(merged, "2026-10-31", -240);
    expect(d.rows.map((r) => [r.name, r.plays])).toEqual([["Song A", 2], ["Song C", 1], ["Song B", 1]]);
    // Newest first: p5 (00:12Z), p3 (00:00:30Z), p2, p1.
    expect(d.playRows.map((r) => [r.name, r.lastPlayed])).toEqual([
      ["Song C", "2026-11-01T00:12:00.000Z"],
      ["Song A", "2026-11-01T00:00:00.000Z"],
      ["Song B", "2026-10-31T23:53:00.000Z"],
      ["Song A", "2026-10-31T23:50:00.000Z"],
    ]);
    expect(buildDay(merged, "2026-11-15", -240).playRows.map((r) => r.lastPlayed)).toEqual(["2026-11-15T10:00:00.000Z"]);
    // k1 is a catalog play: no day holds it.
    expect(buildDay(merged, "2026-05-29", -240)).toEqual({ rows: [], playRows: [] });
  });

  it("puts a play exactly at local midnight on the day it opens, not the day before", () => {
    // Local midnight of 2026-11-02 at -240 is 04:00Z. A play lands on the day it STARTED (lane 72720, call 2 A):
    // the 04:00Z play ran 0 s and starts the new day; the 04:02Z play ran 180 s from 03:59Z, so it stays on
    // 2026-11-01 beside the 03:59Z one.
    const h = mergeSegments(F1_SEGMENTS());
    const midnight = minuteOf("2026-11-02T04:00:00.000Z");
    h.plays = [
      ...h.plays.slice(0, 1),
      [2, midnight + 2, -1, 0, 180],
      [2, midnight, -1, 0, 0],
      [2, midnight - 1, -1, 0, 180],
      ...h.plays.slice(1),
    ];
    expect(buildDay(h, "2026-11-02", -240).playRows.map((r) => r.lastPlayed)).toEqual(["2026-11-02T04:00:00.000Z"]);
    expect(buildDay(h, "2026-11-01", -240).playRows.map((r) => r.lastPlayed)).toEqual([
      "2026-11-02T04:02:00.000Z",
      "2026-11-02T03:59:00.000Z",
    ]);
    expectSame(h, -240, ["2026-11-01", "2026-11-02", "2026-11-03"]);
    // F1's p3 (00:00:30Z) is itself the first minute of 2026-11-01 at offset 0.
    expect(buildDay(SINGLE(), "2026-11-01", 0).playRows.map((r) => r.name)).toEqual(["Song C", "Song A"]);
    expect(buildDay(SINGLE(), "2026-10-31", 0).playRows.map((r) => r.name)).toEqual(["Song B", "Song A"]);
  });

  it("on a 1,000-play seeded random history (seed 71484) at three offsets", () => {
    let s = 71484;
    const rand = () => {
      // mulberry32
      s = (s + 0x6d2b79f5) | 0;
      let t = Math.imul(s ^ (s >>> 15), 1 | s);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const int = (n: number) => Math.floor(rand() * n);
    const tracks: HistoryPayload["tracks"] = [];
    for (let i = 0; i < 80; i++) tracks.push([`Song ${i % 60}`, `Artist ${i % 7}`, int(4) - 1, int(3) - 1, int(3) * 100000]);
    // Two ids of one song (case differs): the identity rule must join them.
    tracks.push(["SONG 3", "artist 3", 0, 0, 0]);
    const start = minuteOf("2026-09-01T00:00:00.000Z");
    const span = 92 * 1440;
    const offs = [-300, 0, 330];
    const plays: HistoryPayload["plays"] = [];
    for (let i = 0; i < 1000; i++) {
      const minute = start + int(span);
      const t = int(100) === 0 ? 500 : int(tracks.length); // ~1% unresolvable
      const src = int(7) - 1;
      plays.push(int(20) === 0 ? [t, minute, src, 1] : [t, minute, src, 0, int(400)]);
    }
    // Plays exactly at each offset's local midnight, and ties on one minute.
    for (const off of offs) for (const d of [3, 40, 77]) plays.push([int(tracks.length), start + d * 1440 - off, int(7) - 1, 0, 100]);
    for (let i = 0; i < 6; i++) plays.push([int(tracks.length), start + 50 * 1440 + 7, i - 1, 0, 50]);
    plays.sort((a, b) => b[1] - a[1]);
    const h: HistoryPayload = { images: ["i0", "i1", "i2"], albums: ["a0", "a1"], sources: ["s0", "s1", "s2", "s3", "s4", "s5"], tracks, plays };
    expect(plays.length).toBe(1015);
    for (const off of offs) expectSame(h, off, ["2026-08-30", "2026-12-05"]);
  });
});

describe("planSegmentFetch", () => {
  const manifest: HistoryManifest = { epoch: EPOCH, segments: [["2026-11", 3, 5], ["2026-10", 2, 2], ["catalog", 1, 1]] };
  const stored = (over: Partial<Record<F1Segment, Partial<StoredSegment>>> = {}): StoredSegment[] =>
    (["2026-11", "2026-10", "catalog"] as F1Segment[]).map((s) => ({
      seg: s,
      v: `${EPOCH}.${VERSIONS[s]}`,
      n: seg(s).n,
      shape: HISTORY_SEGMENT_SHAPE,
      ...over[s],
    }));

  it("fetches nothing when every stored record matches", () => {
    expect(planSegmentFetch(manifest, stored())).toEqual([]);
  });
  it("fetches 2026-11 when its stored n is 4 (a missed insert bump)", () => {
    expect(planSegmentFetch(manifest, stored({ "2026-11": { n: 4 } }))).toEqual(["2026-11"]);
  });
  it("fetches every segment when the epoch differs", () => {
    const old = stored({ "2026-11": { v: "6.3" }, "2026-10": { v: "6.2" }, catalog: { v: "6.1" } });
    expect(planSegmentFetch(manifest, old)).toEqual(["2026-11", "2026-10", "catalog"]);
  });
  it("fetches a segment with no record, another version or another shape, in the manifest's order", () => {
    expect(planSegmentFetch(manifest, stored().filter((r) => r.seg !== "2026-10"))).toEqual(["2026-10"]);
    expect(planSegmentFetch(manifest, stored({ catalog: { v: "7.2" } }))).toEqual(["catalog"]);
    expect(planSegmentFetch(manifest, stored({ "2026-10": { shape: "s0" } }))).toEqual(["2026-10"]);
    expect(planSegmentFetch(manifest, [])).toEqual(["2026-11", "2026-10", "catalog"]);
    // A stored segment the manifest does not list asks for nothing.
    expect(planSegmentFetch(manifest, [...stored(), { seg: "2026-09", v: "7.1", n: 1, shape: HISTORY_SEGMENT_SHAPE }])).toEqual([]);
  });
});

function memoryKV(): SearchKV & { map: Map<string, unknown> } {
  const map = new Map<string, unknown>();
  return {
    map,
    keys: async () => [...map.keys()],
    get: async (k) => map.get(k),
    replace: async (k, v, drop) => {
      [...map.keys()].filter(drop).forEach((x) => map.delete(x));
      map.set(k, v);
    },
    del: async (ks) => ks.forEach((k) => map.delete(k)),
    clear: async () => map.clear(),
  };
}

describe("the browser copy, one record per segment", () => {
  it("slotFor keeps the two single bodies' slots and gives a segment its own", () => {
    expect(slotFor(UID, "library")).toEqual({ userKey: UID, epoch: "0", kind: "library", segment: "all", shape: LIBRARY_INDEX_SHAPE });
    expect(slotFor(UID, "history")).toEqual({ userKey: UID, epoch: "0", kind: "history", segment: "all", shape: HISTORY_INDEX_SHAPE });
    expect(slotFor(UID, "history", "2026-11")).toEqual({
      userKey: UID, epoch: "0", kind: "history", segment: "2026-11", shape: HISTORY_SEGMENT_SHAPE,
    });
  });

  it("segmentOk accepts a segment body and refuses a single body or a malformed one", () => {
    for (const s of F1_SEGMENTS()) expect(segmentOk(s)).toBe(true);
    expect(segmentOk({ ...SINGLE(), u: UID, v: "907" })).toBe(false);
    expect(segmentOk({ ...seg("2026-11"), n: "5" })).toBe(false);
    expect(segmentOk({ ...seg("2026-11"), seg: undefined })).toBe(false);
    expect(segmentOk({ ...seg("2026-11"), plays: [[0, 29912280, -1]] })).toBe(false);
    expect(segmentOk({ ...seg("2026-11"), tracks: [["Song A", "Artist 1", 0, 0]] })).toBe(false);
    expect(segmentOk(null)).toBe(false);
    // The single-body validators are unchanged.
    expect(historyOk(SINGLE())).toBe(true);
    expect(libraryOk({ tracks: [] })).toBe(true);
  });

  it("stores each segment in its own record and reads it back", async () => {
    const kv = memoryKV();
    for (const s of F1_SEGMENTS()) await writeStored(kv, slotFor(UID, "history", s.seg), s.v, JSON.stringify(s));
    await writeStored(kv, slotFor(UID, "history"), "907", JSON.stringify({ ...SINGLE(), u: UID, v: "907" }));
    expect(kv.map.size).toBe(4);
    for (const s of F1_SEGMENTS()) expect(await readBody(kv, slotFor(UID, "history", s.seg), segmentOk)).toEqual(s);
    // A newer version of one segment replaces that segment's record only.
    const newer = { ...seg("2026-11", 6), v: "7.4" };
    await writeStored(kv, slotFor(UID, "history", "2026-11"), newer.v, JSON.stringify(newer));
    expect(kv.map.size).toBe(4);
    expect(await readBody(kv, slotFor(UID, "history", "2026-11"), segmentOk)).toEqual(newer);
    expect(await readBody(kv, slotFor(UID, "history", "2026-10"), segmentOk)).toEqual(seg("2026-10"));
  });

  it("deletes the records of segments the manifest no longer lists, and nothing else", async () => {
    const kv = memoryKV();
    const sep = { ...seg("2026-10"), seg: "2026-09", v: "7.5" };
    for (const s of [...F1_SEGMENTS(), sep]) await writeStored(kv, slotFor(UID, "history", s.seg), s.v, JSON.stringify(s));
    await writeStored(kv, slotFor(UID, "history"), "907", JSON.stringify({ ...SINGLE(), u: UID, v: "907" }));
    await writeStored(kv, slotFor(UID, "library"), "41", JSON.stringify({ u: UID, v: "41", images: [], albums: [], playlists: [], tracks: [] }));
    const before = [...kv.map.keys()];
    await dropUnlistedSegments(kv, UID, { epoch: EPOCH, segments: [["2026-11", 3, 5], ["catalog", 1, 1]] });
    const gone = before.filter((k) => !kv.map.has(k)).map((k) => JSON.parse(k)[3]);
    expect(gone.sort()).toEqual(["2026-09", "2026-10"]);
    expect(kv.map.size).toBe(4);
    expect(await readBody(kv, slotFor(UID, "history", "2026-11"), segmentOk)).toEqual(seg("2026-11"));
    expect(await readBody(kv, slotFor(UID, "history"), historyOk)).not.toBeNull();
  });
});
