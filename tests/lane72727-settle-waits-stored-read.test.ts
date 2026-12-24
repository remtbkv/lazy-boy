// Lane 72727, review of lane 72717's 2bb3b190: on a repeat open with every history segment stored, SegmentHistory's
// fetch() and read() wait on the same idle-callback parse, and den-home fills the pair's stored() only after
// Promise.all([lib.read(), hist.read()]), two microtasks after fetch() answers. The pair's history-first settle then
// read stored() while it was still empty and built search from the history alone: library songs never played went
// missing until the network library landed. Each settle now waits for the read that fills stored()
// (SearchPairDeps.storedRead). Held here with den-home's wiring copied: the real SegmentHistory and SearchPair, the
// stored ref filled by the same Promise.all, a held network library.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { SearchPair, SegmentHistory, type PairSettle } from "@/lib/search-pair";
import type { HistoryManifest, HistorySegment } from "@/lib/history-segments";
import { slotFor, writeStored, type SearchKV } from "@/lib/search-cache";
import type { HistoryPayload } from "@/lib/history-days";
import { f1Segment, type F1Segment } from "./fixtures/history-f1-segments";

const UID = "ownerownerow";
const EPOCH = "e7";
const MANIFEST: HistoryManifest = { epoch: EPOCH, segments: [["2026-11", 3, 5], ["2026-10", 2, 2], ["catalog", 1, 1]] };
const ALL: F1Segment[] = ["2026-11", "2026-10", "catalog"];
const seg = (s: F1Segment) =>
  f1Segment(s, UID, `${EPOCH}.${MANIFEST.segments.find(([k]) => k === s)![1]}`) as HistorySegment;

type Lib = { u: string; tracks: unknown[] };
/** The stored library: one song never played, which only the library half knows. */
const STORED_LIB: Lib = { u: UID, tracks: [["never played", "Artist"]] };

function memoryKV(): SearchKV {
  const map = new Map<string, unknown>();
  return {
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

/** den-home's mount, as wired there: the pair (first effect), the stored read (second), load() (third). */
async function repeatOpen(opts: { wired: boolean }) {
  const kv = memoryKV();
  for (const b of ALL.map(seg)) {
    await writeStored(kv, slotFor(UID, "history", b.seg, EPOCH), b.v, JSON.stringify(b), null, b.n);
  }
  const idleQ: (() => void)[] = [];
  const hist = new SegmentHistory({
    uid: UID,
    manifest: MANIFEST,
    kv,
    fetch: async () => {
      throw new Error("nothing to fetch on this open");
    },
    idle: (cb) => idleQ.push(cb),
  });
  const libNet = deferred<Lib | null>();
  const stored = { current: { lib: null as Lib | null, hist: null as HistoryPayload | null } };
  const storedRead = { current: null as Promise<void> | null };
  const settles: { s: PairSettle<Lib, HistoryPayload>; pair: boolean }[] = [];
  const pair = new SearchPair<Lib, HistoryPayload>({
    fetchLib: () => libNet.promise,
    fetchHist: () => hist.fetch(),
    stored: () => stored.current,
    ...(opts.wired ? { storedRead: () => storedRead.current } : {}),
    onSettle: (s, _h, both) => settles.push({ s, pair: !!both }),
    retryMs: 30_000,
  });
  // den-home's stored-copy effect: the library's copy reads at once, the history's waits for the idle parse.
  storedRead.current = Promise.all([Promise.resolve(STORED_LIB), hist.read()]).then(([l, h]) => {
    stored.current = { lib: l, hist: h };
  });
  pair.load();
  await flush();
  return { idleQ, libNet, settles };
}

describe("72727: the pair's settles wait for the stored read", () => {
  it("the history-first settle of a repeat open builds with the stored library", async () => {
    const { idleQ, settles } = await repeatOpen({ wired: true });
    expect(settles).toHaveLength(0);
    expect(idleQ).toHaveLength(1); // the one shared parse (lane 72717) is kept
    idleQ.shift()!();
    await flush();
    expect(settles).toHaveLength(1);
    expect(settles[0].pair).toBe(false);
    expect(settles[0].s.lib).toBe(STORED_LIB);
    expect(settles[0].s.hist?.tracks.length).toBeGreaterThan(0);
  });

  it("a network library that fails before the read finishes settles on the stored library", async () => {
    const { idleQ, libNet, settles } = await repeatOpen({ wired: true });
    libNet.resolve(null);
    await flush();
    expect(settles).toHaveLength(0); // the history is still parsing; the pair waits for both
    idleQ.shift()!();
    await flush();
    expect(settles).toHaveLength(1);
    expect(settles[0].pair).toBe(true);
    expect(settles[0].s.lib).toBe(STORED_LIB);
    expect(settles[0].s.clearLib).toBe(true); // the failed half is still retried
  });

  it("control: without storedRead the settle reads stored() before the read fills it", async () => {
    const { idleQ, settles } = await repeatOpen({ wired: false });
    idleQ.shift()!();
    await flush();
    expect(settles[0].s.lib).toBeNull();
  });

  it("den-home passes its stored read to the pair", () => {
    const src = readFileSync("src/app/(app)/home/den-home.tsx", "utf8");
    expect(src).toContain("storedRead: () => storedRead.current,");
    expect(src).toContain("storedRead.current = Promise.all([c.lib.read(), c.hist.read()])");
  });
});
