// Lane 72717: on a repeat visit, SegmentHistory.fetch() with nothing to fetch waited for an idle callback of its own
// after read() had parsed the same stored records in another; in the lab that second callback came ~1 s later, the
// history half complete and waiting on it. Now such a fetch() waits only for the one shared parse. Held here: one idle
// callback for read() and fetch() together, a fetch() alone still parsing inside one, a fetched segment keeping its
// own, and a bad stored record still fetched again.
import { describe, expect, it } from "vitest";
import { SegmentHistory } from "@/lib/search-pair";
import { mergeSegments, type HistoryManifest, type HistorySegment } from "@/lib/history-segments";
import { slotFor, writeStored, type SearchKV } from "@/lib/search-cache";
import { HISTORY_SEGMENT_SHAPE } from "@/lib/search-shape";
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

async function storeSegments(kv: SearchKV, bodies: HistorySegment[], epoch = EPOCH) {
  for (const b of bodies) await writeStored(kv, slotFor(UID, "history", b.seg, epoch), b.v, JSON.stringify(b), null, b.n);
}

const F1_MERGED = () => mergeSegments(ALL.map((s) => seg(s)));
const names = (h: HistoryPayload | null) => h?.plays.map(([t, m]) => `${h.tracks[t][0]}@${m}`);

// Lane 72717 starts here. The fixtures above are lane 71486's (tests/lane71486-home-loads-segments.test.ts), copied.

/** How many idle callbacks the loader asked for, and a run of one at a time. */
function countingIdle() {
  const q: (() => void)[] = [];
  let asked = 0;
  return {
    q,
    asked: () => asked,
    idle: (cb: () => void) => {
      asked++;
      q.push(cb);
    },
    runOne: () => q.shift()?.(),
  };
}

async function repeatVisit() {
  const kv = memoryKV();
  await storeSegments(kv, ALL.map((s) => seg(s)));
  const n = net();
  const iq = countingIdle();
  const h = new SegmentHistory({ uid: UID, manifest: MANIFEST, kv, fetch: n.fetch, idle: iq.idle });
  return { h, n, iq };
}

describe("72717: a fetch() with nothing to fetch shares read()'s parse of the stored records", () => {
  it("a repeat visit (every segment stored at the manifest's version) reaches the merge after ONE idle callback", async () => {
    const { h, n, iq } = await repeatVisit();
    const read = h.read();
    let fetched: HistoryPayload | null | undefined;
    void h.fetch().then((x) => (fetched = x));
    await flush();
    expect(n.calls).toHaveLength(0);
    expect(iq.asked()).toBe(1);
    expect(fetched).toBeUndefined(); // the parse still waits for the idle callback
    iq.runOne();
    await flush();
    expect(iq.asked()).toBe(1);
    expect(names(fetched!)).toEqual(names(F1_MERGED()));
    expect(names(await read)).toEqual(names(F1_MERGED()));
  });

  it("fetch() alone, with nothing to fetch, still parses inside an idle callback", async () => {
    const { h, iq } = await repeatVisit();
    let fetched: HistoryPayload | null | undefined;
    void h.fetch().then((x) => (fetched = x));
    await flush();
    expect(fetched).toBeUndefined();
    expect(iq.asked()).toBe(1);
    iq.runOne();
    await flush();
    expect(names(fetched!)).toEqual(names(F1_MERGED()));
  });

  it("a segment to fetch keeps its own idle callback after the response lands", async () => {
    const kv = memoryKV();
    await storeSegments(kv, [seg("2026-10"), seg("catalog")]);
    const n = net();
    const iq = countingIdle();
    const h = new SegmentHistory({ uid: UID, manifest: MANIFEST, kv, fetch: n.fetch, idle: iq.idle });
    let fetched: HistoryPayload | null | undefined;
    void h.fetch().then((x) => (fetched = x));
    await flush();
    expect(n.calls.map((c) => c.url)).toEqual([url("2026-11", 3)]);
    n.answer(url("2026-11", 3), res(seg("2026-11")));
    await flush();
    expect(fetched).toBeUndefined();
    expect(iq.asked()).toBe(1);
    iq.runOne();
    await flush();
    expect(names(fetched!)).toEqual(names(F1_MERGED()));
  });

  it("a stored record that fails its checks is still fetched again, as before", async () => {
    const kv = memoryKV();
    await storeSegments(kv, ALL.map((s) => seg(s)));
    const key = [...kv.map.keys()].find((k) => k.includes("2026-10"))!;
    kv.map.set(key, { ...(kv.map.get(key) as object), text: "{not json" });
    const n = net();
    const iq = countingIdle();
    const h = new SegmentHistory({ uid: UID, manifest: MANIFEST, kv, fetch: n.fetch, idle: iq.idle });
    let first: HistoryPayload | null | undefined;
    void h.fetch().then((x) => (first = x));
    await flush();
    iq.runOne();
    await flush();
    expect(first).toBeNull();
    const again = h.fetch();
    await flush();
    expect(n.calls.map((c) => c.url)).toEqual([url("2026-10", 2)]);
    n.answer(url("2026-10", 2), res(seg("2026-10")));
    await flush();
    iq.runOne();
    expect(names(await again)).toEqual(names(F1_MERGED()));
  });
});
