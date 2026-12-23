// Lane 7643, audit finding F3 (lane 7613's REPORT): a refresh that patched the history payload
// while the search pair was still in flight replaced the history ref, and the pair's handler then
// bailed as "superseded". Skipped with it: the stored-copy fallback for a failed half, the failed
// half's ref clear + retry, and playsKnown. With the library half failed, search lost every
// never-played library song for the visit. SearchPair is den-home's loadIndex/doRefresh
// coordination (src/lib/search-pair.ts).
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

const storedLib: L = { tracks: ["stored-lib-song"] };
const storedHist: H = { tracks: ["stored-hist-song"], plays: [1] };

function harness() {
  let t = 1_000;
  const libFetches: ReturnType<typeof deferred<L | null>>[] = [];
  const histFetches: ReturnType<typeof deferred<H | null>>[] = [];
  const settles: { s: PairSettle<L, H>; h: H | null }[] = [];
  const pair = new SearchPair<L, H>({
    fetchLib: () => {
      const d = deferred<L | null>();
      libFetches.push(d);
      return d.promise;
    },
    fetchHist: () => {
      const d = deferred<H | null>();
      histFetches.push(d);
      return d.promise;
    },
    stored: () => ({ lib: storedLib, hist: storedHist }),
    onSettle: (s, h) => settles.push({ s, h }),
    retryMs: 30_000,
    now: () => t,
  });
  return { pair, libFetches, histFetches, settles, advance: (ms: number) => (t += ms) };
}

let patchCalls = 0;
const addPlay = (h: H): H => {
  patchCalls++;
  return { ...h, plays: [99, ...h.plays] };
};

describe("lane 7643 F3: a refresh patching the history half mid-pair keeps the pair's settle", () => {
  it("library half failed: the stored library answers, its retry is armed, plays are known", async () => {
    const { pair, libFetches, histFetches, settles, advance } = harness();
    patchCalls = 0;
    pair.load();
    const netHist: H = { tracks: ["net-hist-song"], plays: [5] };
    histFetches[0].resolve(netHist);
    // The mount refresh's reply lands while the library half is still downloading.
    const patching = pair.patchHistory(addPlay);
    patching.catch(() => {});
    await flush();
    libFetches[0].resolve(null); // the library half fails
    const p = await patching;
    await flush();

    expect(p).not.toBe("refetch");
    // Lane 71486: the history half, landing first, settles on its own (history-ready no longer waits for the
    // library), then the pair settles on both; the pair's settle is the second.
    expect(settles).toHaveLength(2);
    expect(settles[0].h?.plays).toEqual([5]);
    const { s, h } = settles[1];
    expect(s.build).toBe(true);
    // The stored copy stands in for the failed library half: never-played songs stay findable.
    expect(s.lib).toBe(storedLib);
    // The pair settles on the PATCHED history, applied once: the refresh's play is not undone.
    expect(s.hist?.plays).toEqual([99, 5]);
    expect(h?.plays).toEqual([99, 5]);
    expect(patchCalls).toBe(1);
    expect(s.playsKnown).toBe(true);
    // The failed half's ref is cleared and its retry armed: nothing inside the window...
    expect(pair.lib).toBeNull();
    pair.load();
    expect(libFetches).toHaveLength(1);
    // ...and the library half alone is refetched once the window has passed.
    advance(30_001);
    pair.load();
    expect(libFetches).toHaveLength(2);
    expect(histFetches).toHaveLength(1);
  });

  it("both halves healthy: the settle runs on the patched history, not the fetched one", async () => {
    const { pair, libFetches, histFetches, settles } = harness();
    patchCalls = 0;
    pair.load();
    histFetches[0].resolve({ tracks: ["a"], plays: [5] });
    const patching = pair.patchHistory(addPlay);
    patching.catch(() => {});
    await flush();
    const netLib: L = { tracks: ["lib-song"] };
    libFetches[0].resolve(netLib);
    await patching;
    await flush();

    // Lane 71486: the history-first settle, then the pair's.
    expect(settles).toHaveLength(2);
    expect(settles[1].s.lib).toBe(netLib);
    expect(settles[1].s.hist?.plays).toEqual([99, 5]);
    expect(settles[1].h?.plays).toEqual([99, 5]);
    expect(settles[1].s.playsKnown).toBe(true);
    expect(patchCalls).toBe(1);
    // Settled and healthy: loadIndex stays idempotent.
    pair.load();
    expect(libFetches).toHaveLength(1);
    expect(histFetches).toHaveLength(1);
  });

  it("a patch after the pair settled does not settle it again", async () => {
    const { pair, libFetches, histFetches, settles } = harness();
    pair.load();
    histFetches[0].resolve({ tracks: ["a"], plays: [5] });
    libFetches[0].resolve({ tracks: ["b"] });
    await flush();
    // Lane 71486: the history half landed first, so it settled on its own before the pair did.
    expect(settles).toHaveLength(2);
    const p = await pair.patchHistory(addPlay);
    await flush();
    expect(p).toMatchObject({ hist: { plays: [99, 5] } });
    expect(settles).toHaveLength(2);
  });

  it("the drop-and-refetch path still supersedes the old pair", async () => {
    const { pair, libFetches, histFetches, settles } = harness();
    pair.load();
    histFetches[0].resolve(null); // no history payload in memory
    expect(await pair.patchHistory(addPlay)).toBe("refetch");
    expect(histFetches).toHaveLength(2);
    libFetches[0].resolve({ tracks: ["b"] });
    await flush();
    // Only the new pair (library + refetched history) settles.
    expect(settles).toHaveLength(0);
    histFetches[1].resolve({ tracks: ["a"], plays: [5] });
    await flush();
    expect(settles).toHaveLength(1);
    expect(settles[0].s.hist?.plays).toEqual([5]);
  });
});
