// Lane 71486 (P3c, lane 71479's PLAN_LANES.md "71486"): Home loads the history as monthly segments. Pure: SearchPair,
// SegmentHistory (search-pair.ts) and the browser copy (search-cache.ts) over fixture F1, a Map for IndexedDB, a
// scripted fetch and an injected idle scheduler. No DOM (the repo has none), no network, no store.
//
// Known answers from the section: the history half settles with the library request held open (lib null, playsKnown
// true); every F1 segment stored at the manifest's version starts no request; 2026-11 stale starts exactly one, for
// 2026-11; segment requests carry no If-None-Match; requests start before the idle callback runs. Codex review
// (CODEX_REVIEW_0835.md) items 10, 11 and 12, each as a test: an all-hit visit reaches history-ready, an empty
// manifest, one failed segment retried alone, a response newer than the manifest, validation before storage or merge,
// an older fetch never replacing a newer body.
import { describe, expect, it } from "vitest";
import { SearchPair, SegmentHistory, type PairSettle } from "@/lib/search-pair";
import { mergeSegments, type HistoryManifest, type HistorySegment } from "@/lib/history-segments";
import { slotFor, writeStored, type SearchKV } from "@/lib/search-cache";
import { HISTORY_INDEX_SHAPE, HISTORY_SEGMENT_SHAPE, LIBRARY_INDEX_SHAPE } from "@/lib/search-shape";
import type { HistoryPayload } from "@/lib/history-days";
import { f1Segment, type F1Segment } from "./fixtures/history-f1-segments";

const UID = "ownerownerow";
const EPOCH = "e7";
const MANIFEST: HistoryManifest = { epoch: EPOCH, segments: [["2026-11", 3, 5], ["2026-10", 2, 2], ["catalog", 1, 1]] };
const seg = (s: F1Segment, version = String(MANIFEST.segments.find(([k]) => k === s)![1]), n?: number) =>
  f1Segment(s, UID, `${EPOCH}.${version}`, n) as HistorySegment;
const ALL: F1Segment[] = ["2026-11", "2026-10", "catalog"];
const url = (s: string, v: number) => `/api/search/h/${s}?v=${EPOCH}.${v}&s=${HISTORY_SEGMENT_SHAPE}`;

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

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}
const flush = async () => {
  for (let k = 0; k < 20; k++) await new Promise((r) => setTimeout(r, 0));
};

type Res = { ok: boolean; status: number; headers: { get(n: string): string | null }; text(): Promise<string> };
const res = (body: unknown, status = 200): Res => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: () => null },
  text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
});

/** A scripted network: each request is held until the test answers it. */
function net() {
  const calls: { url: string; init: unknown; d: ReturnType<typeof deferred<Res>> }[] = [];
  const fetch = (u: string, init?: unknown) => {
    const d = deferred<Res>();
    calls.push({ url: u, init, d });
    return d.promise;
  };
  const answer = (u: string, r: Res) => {
    const c = calls.find((x) => x.url === u);
    if (!c) throw new Error(`no request for ${u}; requests: ${calls.map((x) => x.url).join(", ")}`);
    c.d.resolve(r);
  };
  return { calls, fetch, answer };
}

/** The idle scheduler, held until the test runs it. */
function idleQueue() {
  const q: (() => void)[] = [];
  return {
    q,
    idle: (cb: () => void) => void q.push(cb),
    run: () => {
      while (q.length) q.shift()!();
    },
  };
}

async function storeSegments(kv: SearchKV, bodies: HistorySegment[], epoch = EPOCH) {
  for (const b of bodies) await writeStored(kv, slotFor(UID, "history", b.seg, epoch), b.v, JSON.stringify(b), null, b.n);
}

function loader(kv = memoryKV(), manifest: HistoryManifest = MANIFEST) {
  const n = net();
  const iq = idleQueue();
  const h = new SegmentHistory({ uid: UID, manifest, kv, fetch: n.fetch, idle: iq.idle });
  return { h, kv, ...n, ...iq };
}

/** Drive a fetch() to its end: answer nothing more, run the idle queue until the promise settles. */
async function settle<T>(p: Promise<T>, run: () => void): Promise<T> {
  let done = false;
  let v!: T;
  void p.then((x) => {
    done = true;
    v = x;
  });
  for (let k = 0; k < 20 && !done; k++) {
    await flush();
    run();
  }
  if (!done) throw new Error("fetch() did not settle");
  return v;
}

const F1_MERGED = () => mergeSegments(ALL.map((s) => seg(s)));
const names = (h: HistoryPayload | null) => h?.plays.map(([t, m]) => `${h.tracks[t][0]}@${m}`);

describe("71486: the segment loader (SegmentHistory)", () => {
  it("cold store: one request per segment starts before the idle callback runs, none with If-None-Match", async () => {
    const { h, calls, answer, q, run, kv } = loader();
    const p = h.fetch();
    await flush();
    // Issued at mount: the idle queue has not run.
    expect(calls.map((c) => c.url)).toEqual([url("2026-11", 3), url("2026-10", 2), url("catalog", 1)]);
    for (const c of calls) {
      const headers = (c.init as { headers?: Record<string, string> } | undefined)?.headers ?? {};
      expect(Object.keys(headers).map((k) => k.toLowerCase())).not.toContain("if-none-match");
    }
    for (const s of ALL) answer(url(s, MANIFEST.segments.find(([k]) => k === s)![1]), res(seg(s)));
    await flush();
    // The bodies landed; parse and merge wait for the idle callback.
    let done = false;
    void p.then(() => (done = true));
    await flush();
    expect(done).toBe(false);
    expect(q.length).toBeGreaterThan(0);
    run();
    const merged = await settle(p, run);
    expect(merged).toEqual(F1_MERGED());
    // Each segment stored in its own record, under the manifest's epoch, with its version and n.
    const keys = [...kv.map.keys()].map((k) => JSON.parse(k));
    expect(keys.map((k) => [k[1], k[3], k[4], k[5]]).sort()).toEqual(
      [[EPOCH, "2026-10", "e7.2", "s1"], [EPOCH, "2026-11", "e7.3", "s1"], [EPOCH, "catalog", "e7.1", "s1"]].sort(),
    );
    for (const v of kv.map.values()) expect(typeof (v as { n?: unknown }).n).toBe("number");
  });

  it("every F1 segment stored at the manifest's version: no request, and the merged history is complete", async () => {
    const kv = memoryKV();
    await storeSegments(kv, ALL.map((s) => seg(s)));
    const { h, calls, run } = loader(kv);
    const merged = await settle(h.fetch(), run);
    expect(calls).toHaveLength(0);
    expect(merged).toEqual(F1_MERGED());
    // p6, p5, p3, p2, p1, k1.
    expect(names(merged)).toEqual([
      "Song A@29912280", "Song C@29891532", "Song A@29891520", "Song B@29891513", "Song A@29891510", "Song K@29668320",
    ]);
  });

  it("2026-11 stale (an older version, or a stored n of 4): exactly one request, for 2026-11", async () => {
    for (const stale of [seg("2026-11", "2"), seg("2026-11", "3", 4)]) {
      const kv = memoryKV();
      await storeSegments(kv, [stale, seg("2026-10"), seg("catalog")]);
      const { h, calls, answer, run } = loader(kv);
      const p = h.fetch();
      await flush();
      expect(calls.map((c) => c.url)).toEqual([url("2026-11", 3)]);
      answer(url("2026-11", 3), res(seg("2026-11")));
      expect(await settle(p, run)).toEqual(F1_MERGED());
    }
  });

  it("an empty manifest: no request, an empty history", async () => {
    const { h, calls, run } = loader(memoryKV(), { epoch: EPOCH, segments: [] });
    const merged = await settle(h.fetch(), run);
    expect(calls).toHaveLength(0);
    expect(merged).toEqual({ images: [], albums: [], sources: [], tracks: [], plays: [] });
  });

  it("one failed segment: the half fails, and the next load fetches that segment alone", async () => {
    const { h, calls, answer, run } = loader();
    const p1 = h.fetch();
    await flush();
    answer(url("2026-11", 3), res(seg("2026-11")));
    answer(url("2026-10", 2), res("boom", 500));
    answer(url("catalog", 1), res(seg("catalog")));
    expect(await settle(p1, run)).toBeNull();
    const p2 = h.fetch();
    await flush();
    expect(calls.map((c) => c.url)).toEqual([url("2026-11", 3), url("2026-10", 2), url("catalog", 1), url("2026-10", 2)]);
    calls[3].d.resolve(res(seg("2026-10")));
    expect(await settle(p2, run)).toEqual(F1_MERGED());
  });

  it("a response newer than the manifest is kept and stored under its own version", async () => {
    const { h, answer, run, kv } = loader();
    const p = h.fetch();
    await flush();
    const newer = seg("2026-11", "4", 6);
    answer(url("2026-11", 3), res(newer));
    answer(url("2026-10", 2), res(seg("2026-10")));
    answer(url("catalog", 1), res(seg("catalog")));
    expect(await settle(p, run)).toEqual(mergeSegments([newer, seg("2026-10"), seg("catalog")]));
    const k = [...kv.map.keys()].map((x) => JSON.parse(x)).find((x) => x[3] === "2026-11");
    expect(k[4]).toBe("e7.4");
    expect((kv.map.get(JSON.stringify(k)) as { n: number }).n).toBe(6);
  });

  it("refuses, before storage or merge, a body that is older, of another epoch, segment or user, or with a bad reference", async () => {
    const bad: [string, unknown][] = [
      ["older version", seg("2026-11", "2")],
      ["another epoch", { ...seg("2026-11"), v: "e8.3" }],
      ["another segment", { ...seg("2026-10", "3"), n: 5 }],
      ["another user", { ...seg("2026-11"), u: "someoneelse1" }],
      ["a track index past the table", { ...seg("2026-11"), plays: [[9, 29912280, -1, 200]] }],
      ["an image index past the table", { ...seg("2026-11"), tracks: [["Song A", "Artist 1", 5, 0, 200000], ["Song C", "Artist 1", 0, 0, 0]] }],
      ["a source index past the table", { ...seg("2026-11"), plays: [[0, 29912280, 3, 200]] }],
      ["a minute outside the month", { ...seg("2026-11"), plays: [[0, 29891510, -1, 200]] }],
      ["not JSON", "{"],
    ];
    for (const [why, body] of bad) {
      const { h, answer, run, kv } = loader();
      const p = h.fetch();
      await flush();
      answer(url("2026-11", 3), res(body));
      answer(url("2026-10", 2), res(seg("2026-10")));
      answer(url("catalog", 1), res(seg("catalog")));
      expect(await settle(p, run), why).toBeNull();
      const stored = [...kv.map.keys()].map((x) => JSON.parse(x)[3]);
      expect(stored, why).not.toContain("2026-11");
    }
  });

  it("an older fetch landing after a newer one never replaces the newer body", async () => {
    const { h, calls, run } = loader();
    const p1 = h.fetch();
    await flush();
    // The refresh hands a newer manifest: 2026-11 moved to v4 (a play landed in it).
    expect(h.setManifest({ epoch: EPOCH, segments: [["2026-11", 4, 6], ["2026-10", 2, 2], ["catalog", 1, 1]] })).toBe(true);
    const p2 = h.fetch();
    await flush();
    const newer = seg("2026-11", "4", 6);
    // The second fetch's 2026-11 lands first, then the first fetch's older body.
    calls.filter((c) => c.url === url("2026-11", 4)).forEach((c) => c.d.resolve(res(newer)));
    calls.filter((c) => c.url.startsWith("/api/search/h/2026-10")).forEach((c) => c.d.resolve(res(seg("2026-10"))));
    calls.filter((c) => c.url.startsWith("/api/search/h/catalog")).forEach((c) => c.d.resolve(res(seg("catalog"))));
    const want = mergeSegments([newer, seg("2026-10"), seg("catalog")]);
    expect(await settle(p2, run)).toEqual(want);
    calls.filter((c) => c.url === url("2026-11", 3)).forEach((c) => c.d.resolve(res(seg("2026-11"))));
    await settle(p1, run);
    // A third load with the newer manifest asks for nothing and still merges v4.
    const n0 = calls.length;
    expect(await settle(h.fetch(), run)).toEqual(want);
    expect(calls.length).toBe(n0);
  });

  it("setManifest: the same manifest changes nothing; a moved segment is the only one fetched again", async () => {
    const kv = memoryKV();
    await storeSegments(kv, ALL.map((s) => seg(s)));
    const { h, calls, answer, run } = loader(kv);
    await settle(h.fetch(), run);
    expect(h.setManifest(MANIFEST)).toBe(false);
    expect(h.setManifest({ epoch: EPOCH, segments: [["2026-11", 3, 5], ["2026-10", 3, 2], ["catalog", 1, 1]] })).toBe(true);
    const p = h.fetch();
    await flush();
    expect(calls.map((c) => c.url)).toEqual([`/api/search/h/2026-10?v=${EPOCH}.3&s=s1`]);
    answer(`/api/search/h/2026-10?v=${EPOCH}.3&s=s1`, res(seg("2026-10", "3")));
    expect(await settle(p, run)).toEqual(F1_MERGED());
  });
});

describe("71486: the stored copy feeds search only (read)", () => {
  it("stored months complete up to an older month: read() merges them; the network half still fetches", async () => {
    const kv = memoryKV();
    await storeSegments(kv, [seg("2026-10", "1"), seg("catalog")]);
    const { h, calls, run } = loader(kv);
    const stored = await settle(h.read(), run);
    expect(stored).toEqual(mergeSegments([seg("2026-10", "1"), seg("catalog")]));
    void h.fetch();
    await flush();
    expect(calls.map((c) => c.url)).toEqual([url("2026-11", 3), url("2026-10", 2)]);
  });

  it("a gap (an older month missing below a stored one) is partial: read() answers null", async () => {
    const kv = memoryKV();
    await storeSegments(kv, [seg("2026-11"), seg("catalog")]);
    const { h, run } = loader(kv);
    expect(await settle(h.read(), run)).toBeNull();
  });

  it("the mount read deletes the single history body and records of another epoch or shape, keeps the library", async () => {
    const kv = memoryKV();
    await storeSegments(kv, [seg("2026-10")]);
    await storeSegments(kv, [{ ...seg("2026-11"), v: "e6.3" }], "e6");
    await writeStored(kv, slotFor(UID, "history"), "907", JSON.stringify({ u: UID, v: "907", images: [], albums: [], sources: [], tracks: [], plays: [] }));
    await writeStored(kv, slotFor(UID, "library"), "41", JSON.stringify({ u: UID, v: "41", images: [], albums: [], playlists: [], tracks: [] }));
    const { h, run } = loader(kv);
    await settle(h.read(), run);
    const left = [...kv.map.keys()].map((k) => JSON.parse(k));
    expect(left.map((k) => [k[1], k[2], k[3], k[5]]).sort()).toEqual(
      [[EPOCH, "history", "2026-10", HISTORY_SEGMENT_SHAPE], ["0", "library", "all", LIBRARY_INDEX_SHAPE]].sort(),
    );
    expect(left.some((k) => k[5] === HISTORY_INDEX_SHAPE)).toBe(false);
  });
});

describe("71486: history-ready no longer waits for the library half (SearchPair)", () => {
  type L = { tracks: string[] };
  function pair(fetchHist: () => Promise<HistoryPayload | null>, storedLib: L | null = null) {
    const libs: ReturnType<typeof deferred<L | null>>[] = [];
    const settles: { s: PairSettle<L, HistoryPayload>; h: HistoryPayload | null }[] = [];
    let t = 1_000;
    const p = new SearchPair<L, HistoryPayload>({
      fetchLib: () => {
        const d = deferred<L | null>();
        libs.push(d);
        return d.promise;
      },
      fetchHist,
      stored: () => ({ lib: storedLib, hist: null }),
      onSettle: (s, h) => settles.push({ s, h }),
      retryMs: 30_000,
      now: () => t,
    });
    return { p, libs, settles, advance: (ms: number) => (t += ms) };
  }

  it("with the library request held open, the history half settles: lib null, playsKnown true", async () => {
    const hist = F1_MERGED();
    const { p, libs, settles } = pair(async () => hist);
    p.load();
    await flush();
    expect(settles).toHaveLength(1);
    expect(settles[0].s.lib).toBeNull();
    expect(settles[0].s.playsKnown).toBe(true);
    expect(settles[0].s.build).toBe(true);
    expect(settles[0].h).toBe(hist);
    // The held library request is neither dropped nor retried.
    expect(settles[0].s.clearLib).toBe(false);
    expect(settles[0].s.armRetry).toBe(false);
    expect(p.lib).not.toBeNull();
    // The library lands: the pair settles again with both halves.
    const lib: L = { tracks: ["l"] };
    libs[0].resolve(lib);
    await flush();
    expect(settles).toHaveLength(2);
    expect(settles[1].s.lib).toBe(lib);
    expect(settles[1].h).toBe(hist);
  });

  it("an all-hit visit (no history request) reaches history-ready with the library held open", async () => {
    const kv = memoryKV();
    await storeSegments(kv, ALL.map((s) => seg(s)));
    const l = loader(kv);
    const { p, settles } = pair(() => l.h.fetch());
    p.load();
    for (let k = 0; k < 10 && !settles.length; k++) {
      await flush();
      l.run();
    }
    expect(l.calls).toHaveLength(0);
    expect(settles).toHaveLength(1);
    expect(settles[0].h).toEqual(F1_MERGED());
    expect(settles[0].s.playsKnown).toBe(true);
  });

  it("the library first, then the history: one settle, with both", async () => {
    const h = deferred<HistoryPayload | null>();
    const { p, libs, settles } = pair(() => h.promise);
    p.load();
    libs[0].resolve({ tracks: ["l"] });
    await flush();
    expect(settles).toHaveLength(0);
    h.resolve(F1_MERGED());
    await flush();
    expect(settles).toHaveLength(1);
    expect(settles[0].s.lib).toEqual({ tracks: ["l"] });
  });

  it("a failed history half does not settle early: it waits for the pair, which drops it and arms the retry", async () => {
    const { p, libs, settles } = pair(async () => null);
    p.load();
    await flush();
    expect(settles).toHaveLength(0);
    libs[0].resolve({ tracks: ["l"] });
    await flush();
    expect(settles).toHaveLength(1);
    expect(settles[0].s.clearHist).toBe(true);
    expect(settles[0].s.playsKnown).toBe(false);
  });

  it("a library retry alone does not settle the held history again", async () => {
    const { p, libs, settles, advance } = pair(async () => F1_MERGED());
    p.load();
    await flush();
    libs[0].resolve(null);
    await flush();
    expect(settles).toHaveLength(2);
    advance(30_001);
    p.load();
    await flush();
    expect(libs).toHaveLength(2);
    expect(settles).toHaveLength(2);
    libs[1].resolve({ tracks: ["l"] });
    await flush();
    expect(settles).toHaveLength(3);
  });
});
