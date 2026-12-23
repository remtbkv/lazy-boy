// Lane 71610, finding 70900-1 (decided by lane 71590, Q34, option (b)): while the library half's
// retry window holds a history refetch, SearchPair keeps the held history payload. Shrunk case
// from lane 70900 (seed 70900, case 4, 5 events): load, the library half answers null, the history
// half answers a payload, settle, refetchHistory() at the same clock. Before the fix the healthy
// history half was dropped and nothing fetched, so held() answered null until a load() after the
// window. Known answers; no React, no network.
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

const RETRY_MS = 30_000;

function harness() {
  let t = 1_000;
  const libs: ReturnType<typeof deferred<L | null>>[] = [];
  const hists: ReturnType<typeof deferred<H | null>>[] = [];
  const settles: { s: PairSettle<L, H>; h: H | null }[] = [];
  const storedLib = { tracks: ["stored-l"] };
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
    stored: () => ({ lib: storedLib, hist: null }),
    onSettle: (s, h) => settles.push({ s, h }),
    retryMs: RETRY_MS,
    now: () => t,
  });
  return { pair, libs, hists, settles, storedLib, advance: (ms: number) => (t += ms) };
}

/** The shrunk case's first four events: the library half fails, the history half lands, the pair
 *  settles and arms the window until 31_000. */
async function libFailedWindowArmed() {
  const h = harness();
  const payload: H = { tracks: ["h"], plays: [1] };
  h.pair.load();
  h.libs[0].resolve(null);
  h.hists[0].resolve(payload);
  await flush();
  expect(h.settles.at(-1)?.s.clearLib).toBe(true);
  expect(h.settles.at(-1)?.s.armRetry).toBe(true);
  return { ...h, payload };
}

describe("lane 71610 (finding 70900-1): the library retry window holds a history refetch", () => {
  it("refetchHistory in the window keeps the held history payload and starts no fetch", async () => {
    const { pair, libs, hists, payload } = await libFailedWindowArmed();
    pair.refetchHistory(); // historyBehind (8026-4), at the settle's clock
    expect(hists).toHaveLength(1);
    expect(libs).toHaveLength(1);
    expect(await pair.held()).toBe(payload);
  });

  it("a patch in the window builds on the held payload instead of answering refetch", async () => {
    const { pair, hists, payload, storedLib } = await libFailedWindowArmed();
    pair.refetchHistory();
    const patched: H = { tracks: ["h", "n"], plays: [2, 1] };
    const seen: H[] = [];
    const p = await pair.patchHistory((h) => (seen.push(h), patched));
    expect(seen).toEqual([payload]);
    expect(p).toEqual({ lib: storedLib, hist: patched });
    expect(hists).toHaveLength(1);
    expect(await pair.held()).toBe(patched);
  });

  it("the window is unchanged, and the held refetch runs on the first load after it", async () => {
    const { pair, libs, hists, settles, advance } = await libFailedWindowArmed();
    pair.refetchHistory();
    advance(RETRY_MS - 1); // 30_999
    pair.load();
    expect(libs).toHaveLength(1);
    expect(hists).toHaveLength(1);
    advance(1); // 31_000: the window ends
    pair.load();
    expect(libs).toHaveLength(2);
    expect(hists).toHaveLength(2);
    const fresh: H = { tracks: ["h2"], plays: [3] };
    libs[1].resolve({ tracks: ["l"] });
    hists[1].resolve(fresh);
    await flush();
    expect(settles.at(-1)?.h).toBe(fresh);
    expect(await pair.held()).toBe(fresh);
  });
});
