// Lane 7657, finding F3b (lane 7643's REPORT): once the search pair settled with the library half
// failed, the settle cleared the library ref (so the retry can refetch it) and a refresh that then
// patched the history half returned `lib: null`. den-home builds the search set from what the patch
// returns (`setEntries(buildEntries(p.lib, p.hist))`), so every never-played library song the
// browser's stored copy was answering dropped out of search until the library retry landed.
// SearchPair is den-home's loadIndex/doRefresh coordination (src/lib/search-pair.ts).
import { describe, expect, it } from "vitest";
import { settlePayloads } from "@/lib/home-recovery";
import { SearchPair, type PairSettle } from "@/lib/search-pair";

type L = { tracks: string[] };
type H = { tracks: string[]; plays: number[] };

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}
const flush = () => new Promise((r) => setTimeout(r, 0));

const storedLib: L = { tracks: ["stored"] };
const storedHist: H = { tracks: ["stored-hist-song"], plays: [1] };

function harness(stored: { lib: L | null; hist: H | null } = { lib: storedLib, hist: storedHist }) {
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
    stored: () => stored,
    onSettle: (s, h) => settles.push({ s, h }),
    retryMs: 30_000,
    now: () => t,
  });
  return { pair, libFetches, histFetches, settles, advance: (ms: number) => (t += ms) };
}

const addPlay = (h: H): H => ({ ...h, plays: [99, ...h.plays] });

// The pair settles with the library half failed and the history half delivered.
async function settledWithLibraryFailed(h: ReturnType<typeof harness>) {
  h.pair.load();
  h.libFetches[0].resolve(null);
  h.histFetches[0].resolve({ tracks: ["net-hist-song"], plays: [5] });
  await flush();
}

describe("lane 7657 F3b: a patch after the pair settled with the library half failed", () => {
  it("builds from the stored library copy, as the settle did (7643's probe)", async () => {
    const h = harness();
    await settledWithLibraryFailed(h);
    expect(h.settles).toHaveLength(1);
    expect(h.settles[0].s.lib).toBe(storedLib);
    expect(h.pair.lib).toBeNull(); // cleared for the retry

    const p = await h.pair.patchHistory(addPlay);

    expect(p).toMatchObject({ lib: { tracks: ["stored"] } });
    if (!p || p === "refetch") throw new Error("expected a patched payload");
    expect(p.lib).toBe(storedLib);
    expect(p.hist.plays).toEqual([99, 5]);
    // The playsKnown side: the patch always carries a history half, so a set built from it
    // knows plays exactly as the settle's set did; den-home's patch path leaves playsKnown as is.
    expect(settlePayloads(p.lib, p.hist).playsKnown).toBe(true);
    expect(h.settles[0].s.playsKnown).toBe(true);
    // The patch neither settles the pair again nor refetches the library inside the window.
    expect(h.settles).toHaveLength(1);
    expect(h.libFetches).toHaveLength(1);
  });

  it("the library retry in flight and failing again: still the stored copy", async () => {
    const h = harness();
    await settledWithLibraryFailed(h);
    h.advance(30_001);
    h.pair.load(); // the retry: the library half alone
    expect(h.libFetches).toHaveLength(2);
    const patching = h.pair.patchHistory(addPlay);
    h.libFetches[1].resolve(null);
    const p = await patching;
    if (!p || p === "refetch") throw new Error("expected a patched payload");
    expect(p.lib).toBe(storedLib);
  });

  it("once the library retry lands, the patch builds from the network copy", async () => {
    const h = harness();
    await settledWithLibraryFailed(h);
    h.advance(30_001);
    h.pair.load();
    const netLib: L = { tracks: ["net-lib-song"] };
    h.libFetches[1].resolve(netLib);
    await flush();
    const p = await h.pair.patchHistory(addPlay);
    if (!p || p === "refetch") throw new Error("expected a patched payload");
    expect(p.lib).toBe(netLib);
  });

  // Since lane 71754 (71740 A3) settlePayloads drops an empty library half under the 30 s retry
  // window, as a failed one, so a first visit's library is fetched again once its scan lands; until
  // then a patch answers the browser's stored copy, as it does after a failed half (lane 71758).
  it("an EMPTY network library is dropped for its retry, and a patch answers the stored copy meanwhile", async () => {
    const h = harness();
    h.pair.load();
    const empty: L = { tracks: [] };
    h.libFetches[0].resolve(empty);
    h.histFetches[0].resolve({ tracks: ["net-hist-song"], plays: [5] });
    await flush();
    const p = await h.pair.patchHistory(addPlay);
    if (!p || p === "refetch") throw new Error("expected a patched payload");
    expect(p.lib).toBe(storedLib);
  });

  it("no stored library copy: the patch still answers lib null", async () => {
    const h = harness({ lib: null, hist: storedHist });
    await settledWithLibraryFailed(h);
    const p = await h.pair.patchHistory(addPlay);
    if (!p || p === "refetch") throw new Error("expected a patched payload");
    expect(p.lib).toBeNull();
    expect(p.hist.plays).toEqual([99, 5]);
  });
});
