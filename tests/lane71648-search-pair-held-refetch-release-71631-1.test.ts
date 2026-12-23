// Lane 71648, finding 71631-1: a history refetch the library retry window held (lane 71610,
// 70900-1) is released by the first patchHistory once the window has ended, not only by load().
// den-home calls load() only at mount, on a query and on search focus, so before the fix a refetch
// held for moved segments (den-home's `seg.setManifest(r.manifest)` caller, which asks once) never
// ran: the refresh's patch built on the held payload and nothing was fetched. Also pins
// refetchHistory at exactly the window's end (now == retryAt), where it no longer holds. Same
// harness as tests/lane71610-search-pair-hold-history-in-lib-window.test.ts. Known answers; no
// React, no network.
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

const RETRY_MS = 30_000;

function harness() {
  let t = 1_000;
  const libs: ReturnType<typeof deferred<L | null>>[] = [];
  const hists: ReturnType<typeof deferred<H | null>>[] = [];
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
    onSettle: () => {},
    retryMs: RETRY_MS,
    now: () => t,
  });
  return { pair, libs, hists, advance: (ms: number) => (t += ms) };
}

/** load, the library half answers null, the history half a payload, settle: the window is armed
 *  until 31_000. */
async function libFailedWindowArmed() {
  const h = harness();
  h.pair.load();
  h.libs[0].resolve(null);
  h.hists[0].resolve({ tracks: ["h"], plays: [1] });
  await flush();
  return h;
}

/** A refetch held at the settle's clock, then a patch `after` ms later: the patch starts the held
 *  refetch and patches the fresh body. */
async function heldRefetchThenPatch(after: number) {
  const { pair, libs, hists, advance } = await libFailedWindowArmed();
  pair.refetchHistory(); // held: 1_000 < 31_000
  expect(hists).toHaveLength(1);
  advance(after);
  const seen: H[] = [];
  const patched: H = { tracks: ["h2", "n"], plays: [4, 3] };
  const p = pair.patchHistory((h) => (seen.push(h), patched));
  await flush();
  expect(hists).toHaveLength(2);
  expect(libs).toHaveLength(2);
  const fresh: H = { tracks: ["h2"], plays: [3] };
  const lib: L = { tracks: ["l"] };
  libs[1].resolve(lib);
  hists[1].resolve(fresh);
  expect(await p).toEqual({ lib, hist: patched });
  expect(seen).toEqual([fresh]);
  expect(await pair.held()).toBe(patched);
}

describe("lane 71648 (finding 71631-1): a held history refetch runs at the first patch after the window", () => {
  it("probe: refetchHistory in the window, 40 s later a patch: 2 history fetches", async () => {
    await heldRefetchThenPatch(40_000);
  });

  it("a patch at exactly the window's end (now == retryAt) starts the held refetch", async () => {
    await heldRefetchThenPatch(RETRY_MS);
  });

  it("refetchHistory at exactly the window's end (now == retryAt) is not held", async () => {
    const { pair, libs, hists, advance } = await libFailedWindowArmed();
    advance(RETRY_MS); // 31_000 == retryAt
    pair.refetchHistory();
    expect(hists).toHaveLength(2);
    expect(libs).toHaveLength(2);
  });
});
