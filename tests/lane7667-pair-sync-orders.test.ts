// Lane 7667, review of lanes 7643 (F3) and 7657 (F3b): the orders of a listen sync against the
// search payload pair that their tests leave out. (1) The sync lands before the pair started:
// the refresh starts it, and it settles once. (2) The library half fails while the pair is in
// flight and the refresh's patch is waiting on it: the patch's own answer, which den-home builds
// the set from after the settle's, carries the stored library copy, so it does not undo the
// settle's fallback. SearchPair is den-home's loadIndex/doRefresh coordination.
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
    now: () => 1_000,
  });
  return { pair, libFetches, histFetches, settles };
}

const addPlay = (h: H): H => ({ ...h, plays: [99, ...h.plays] });

describe("lane 7667: a listen sync against the search payload pair, every order", () => {
  it("before: a sync landing before the pair started starts it, and the pair settles once", async () => {
    const { pair, libFetches, histFetches, settles } = harness();
    expect(await pair.held()).toBeNull();
    expect(await pair.patchHistory(addPlay)).toBe("refetch");
    expect(libFetches).toHaveLength(1);
    expect(histFetches).toHaveLength(1);
    pair.load(); // the idle loadIndex: idempotent
    expect(libFetches).toHaveLength(1);
    expect(histFetches).toHaveLength(1);
    libFetches[0].resolve({ tracks: ["lib-song"] });
    histFetches[0].resolve({ tracks: ["a"], plays: [5] });
    await flush();
    expect(settles).toHaveLength(1);
    expect(settles[0].s.hist?.plays).toEqual([5]);
  });

  it("during: the library half fails mid-pair; the patch's answer carries the stored library, as the settle does", async () => {
    const { pair, libFetches, histFetches, settles } = harness();
    pair.load();
    histFetches[0].resolve({ tracks: ["net-hist-song"], plays: [5] });
    const patching = pair.patchHistory(addPlay);
    patching.catch(() => {});
    await flush();
    libFetches[0].resolve(null);
    const p = await patching;
    await flush();
    // Lane 71486: the history half landed first and settled on its own; the pair's settle is the second.
    expect(settles).toHaveLength(2);
    expect(settles[1].s.lib).toBe(storedLib);
    if (!p || p === "refetch") throw new Error("expected a patched payload");
    expect(p.lib).toBe(storedLib);
    expect(p.hist.plays).toEqual([99, 5]);
  });
});
