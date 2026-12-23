// Lane 70176 (hand-mutant pass over src/lib/search-pair.ts): onStart's `libStarting` names the
// library half, not the history half. den-home reads it to set the ?perf=1 readout's index status
// to "fetching" (den-home.tsx onStart, read by startSearchProbe), so the library retry after a
// failed library half reports "fetching", and a history refetch with the library held does not.
// Control: the first load starts both halves. Known answers; no React, no network.
import { describe, expect, it } from "vitest";
import { SearchPair } from "@/lib/search-pair";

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
  const starts: boolean[] = [];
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
    onStart: (libStarting) => starts.push(libStarting),
    onSettle: () => {},
    retryMs: 30_000,
    now: () => t,
  });
  return { pair, libs, hists, starts, advance: (ms: number) => (t += ms) };
}

describe("lane 70176: SearchPair onStart names the library half", () => {
  it("the library retry after a failed library half starts with libStarting = true", async () => {
    const { pair, libs, hists, starts, advance } = harness();
    pair.load();
    libs[0].resolve(null); // the library half fails
    hists[0].resolve({ tracks: ["h"], plays: [1] });
    await flush();
    advance(30_001);
    pair.load(); // the retry: library half only
    expect(libs).toHaveLength(2);
    expect(hists).toHaveLength(1);
    process.stdout.write(`lane70176 onStart calls: ${JSON.stringify(starts)}\n`);
    expect(starts).toEqual([true, true]);
  });

  it("a history refetch with the library held starts with libStarting = false", async () => {
    const { pair, libs, hists, starts } = harness();
    pair.load();
    libs[0].resolve({ tracks: ["l"] });
    hists[0].resolve({ tracks: ["h"], plays: [1] });
    await flush();
    pair.refetchHistory();
    expect(libs).toHaveLength(1);
    expect(hists).toHaveLength(2);
    expect(starts).toEqual([true, false]);
  });
});
