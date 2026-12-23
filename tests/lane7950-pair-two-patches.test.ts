// Lane 7950, finding 7742-1 (test from lane 7742's audit): two refreshes whose patches both wait on
// the same in-flight history request each patched the body that request delivered, so the second
// patch replaced the first and its plays were dropped from the payload the pair settles on and
// from what den-home builds the set and the day list from. den-home reaches this on Home's mount
// when two forced refreshes start before the idle pair does (held() answers null, so neither waits)
// and both harvest new plays. Known answer: after both patches, the history half holds both
// deltas. The controls pin what one patch, and patches one after the other, did before the fix.
import { describe, expect, it } from "vitest";
import { SearchPair, type PairSettle } from "@/lib/search-pair";

type L = { tracks: string[] };
type H = { tracks: string[]; plays: number[] };

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}
const flush = () => new Promise((r) => setTimeout(r, 0));

function harness() {
  const lib = deferred<L | null>();
  const hist = deferred<H | null>();
  const settles: { s: PairSettle<L, H>; h: H | null }[] = [];
  const pair = new SearchPair<L, H>({
    fetchLib: () => lib.promise,
    fetchHist: () => hist.promise,
    stored: () => ({ lib: null, hist: null }),
    onSettle: (s, h) => settles.push({ s, h }),
    retryMs: 30_000,
    now: () => 1_000,
  });
  return { pair, lib, hist, settles };
}

// patchHistoryPayload's contract, reduced: prepend the delta's plays not already held.
const addPlays = (delta: number[]) => (h: H): H | null => {
  const fresh = delta.filter((p) => !h.plays.includes(p));
  return fresh.length ? { ...h, plays: [...fresh, ...h.plays] } : null;
};

describe("lane 7950: two refresh patches waiting on one in-flight history request", () => {
  it("keeps both deltas: the second patch builds on the first", async () => {
    const { pair, lib, hist, settles } = harness();
    pair.load(); // the idle loadIndex: both halves in flight
    // Refresh A's and refresh B's answers both land while the history half is downloading.
    const a = pair.patchHistory(addPlays([10]));
    const b = pair.patchHistory(addPlays([20]));
    hist.resolve({ tracks: ["t"], plays: [1] });
    lib.resolve({ tracks: ["l"] });
    const [pa, pb] = await Promise.all([a, b]);
    await flush();

    // What the pair holds for the rest of the visit (the next refresh's sinceMinute and patch base).
    const held = await pair.held();
    expect(held?.plays).toEqual(expect.arrayContaining([10, 20, 1]));
    // The pair's settle builds the search set and setHistory from this. Lane 71486: the history half, resolved
    // first, settled on its own before the patches ran; the pair's settle is the second.
    expect(settles).toHaveLength(2);
    expect(settles[1].h?.plays).toEqual(expect.arrayContaining([10, 20, 1]));
    // den-home applies each patch's answer in order; the last one is what stays on screen.
    const last = [pa, pb].filter((p) => p && p !== "refetch").pop() as { hist: H };
    expect(last.hist.plays).toEqual(expect.arrayContaining([10, 20, 1]));
  });

  it("control: patches that run one after the other keep both deltas", async () => {
    const { pair, lib, hist } = harness();
    pair.load();
    hist.resolve({ tracks: ["t"], plays: [1] });
    lib.resolve({ tracks: ["l"] });
    await flush();
    await pair.patchHistory(addPlays([10]));
    await pair.patchHistory(addPlays([20]));
    expect((await pair.held())?.plays).toEqual(expect.arrayContaining([10, 20, 1]));
  });

  it("control: one patch while the pair is in flight patches the fetched body and the settle uses it", async () => {
    const { pair, lib, hist, settles } = harness();
    pair.load();
    const a = pair.patchHistory(addPlays([10]));
    hist.resolve({ tracks: ["t"], plays: [1] });
    lib.resolve({ tracks: ["l"] });
    const pa = await a;
    await flush();
    expect(pa).toEqual({ lib: { tracks: ["l"] }, hist: { tracks: ["t"], plays: [10, 1] } });
    expect((await pair.held())?.plays).toEqual([10, 1]);
    // Lane 71486: the history-first settle, then the pair's, on the patched body.
    expect(settles).toHaveLength(2);
    expect(settles[1].h?.plays).toEqual([10, 1]);
  });

  it("control: one patch that adds nothing answers null and leaves the payload alone", async () => {
    const { pair, lib, hist, settles } = harness();
    pair.load();
    const a = pair.patchHistory(addPlays([1]));
    hist.resolve({ tracks: ["t"], plays: [1] });
    lib.resolve({ tracks: ["l"] });
    expect(await a).toBeNull();
    await flush();
    expect((await pair.held())?.plays).toEqual([1]);
    expect(settles[0].h?.plays).toEqual([1]);
  });

  it("control: one patch with no payload (the history half failed) drops and refetches it", async () => {
    const { pair, lib, hist } = harness();
    pair.load();
    const a = pair.patchHistory(addPlays([10]));
    hist.resolve(null);
    lib.resolve({ tracks: ["l"] });
    expect(await a).toBe("refetch");
  });
});
