// Lane 71385, finding 71330-1: a failed history half is fetched again once the retry window
// passes. Pins src/lib/search-pair.ts:68 `if (s.clearHist) this.hist = null;` — without it the
// resolved-null history promise keeps its ref, load() returns at :50 `if (this.lib && this.hist)
// return;`, and the visit never gets play data (den-home.tsx "A half that failed earlier is
// allowed one retry per window"). Harness copied from tests/lane70176-search-pair-mutants.test.ts.
// Known answers; no React, no network.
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
  let t = 1_000;
  const libs: ReturnType<typeof deferred<L | null>>[] = [];
  const hists: ReturnType<typeof deferred<H | null>>[] = [];
  const settles: { s: PairSettle<L, H>; h: H | null }[] = [];
  const pair = new SearchPair<L, H>({
    fetchLib: () => {
      const d = deferred<L | null>();
      libs.push(d);
      return d.promise;
    },
    fetchHist: () => {
      const d = deferred<H | null>();
      hists.push(d);
      return d.promise;
    },
    stored: () => ({ lib: null, hist: null }),
    onSettle: (s, h) => settles.push({ s, h }),
    retryMs: 1_000,
    now: () => t,
  });
  return { pair, libs, hists, settles, advance: (ms: number) => (t += ms) };
}

describe("lane 71385 (finding 71330-1): a failed history half is refetched after the window", () => {
  it("fetchHist runs again past retryMs and the last settle carries the history payload", async () => {
    const { pair, libs, hists, settles, advance } = harness();
    pair.load();
    libs[0].resolve({ tracks: ["l"] });
    hists[0].resolve(null); // the history half fails
    await flush();
    expect(settles).toHaveLength(1);
    expect(settles[0].h).toBeNull();
    advance(1_001);
    pair.load(); // the retry: history half only
    expect(hists).toHaveLength(2);
    expect(libs).toHaveLength(1);
    const payload = { tracks: ["h"], plays: [1] };
    hists[1].resolve(payload);
    await flush();
    expect(settles).toHaveLength(2);
    expect(settles[1].h).toEqual(payload);
    expect(settles[1].s.hist).toEqual(payload);
  });
});
