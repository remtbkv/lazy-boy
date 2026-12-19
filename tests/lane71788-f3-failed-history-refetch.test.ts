// Lane 71788, finding 71783-F3: one failed history refetch left Home without its in-memory history. The settle
// fell back to the copy stored at mount, the next refresh asked with no `since` and dropped its delta, and nothing
// asked for the half again until a keystroke. On the port line the fix sat in den-home's loadIndex and doRefresh;
// on land (converge/final) those live in src/lib/search-pair.ts SearchPair, so the fix and this test are there
// (land 71758). Harness as tests/lane71330-search-pair-failed-history-refetch.test.ts. Known answers; no React, no
// network.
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

const STORED: H = { tracks: ["stored"], plays: [1] };
const GOOD: H = { tracks: ["a", "b"], plays: [1, 2, 3] };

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
    stored: () => ({ lib: null, hist: STORED }),
    onSettle: (s, h) => settles.push({ s, h }),
    retryMs: 1_000,
    now: () => t,
  });
  return { pair, libs, hists, settles, advance: (ms: number) => (t += ms) };
}

/** A visit whose first pair landed GOOD, then a refetch (a moved segment, historyBehind) that failed. */
async function failedRefetch() {
  const h = harness();
  h.pair.load();
  h.libs[0].resolve({ tracks: ["l"] });
  h.hists[0].resolve(GOOD);
  await flush();
  h.pair.refetchHistory();
  h.hists[1].resolve(null);
  await flush();
  return h;
}

describe("71783-F3: one failed history refetch", () => {
  it("search keeps the plays it knew: the failed refetch settles on the visit's last good history", async () => {
    const { settles } = await failedRefetch();
    const last = settles[settles.length - 1];
    expect(last.h).toBeNull();
    expect(last.s.hist).toEqual(GOOD);
  });

  it("the next refresh still has what memory holds, and its delta is patched into it", async () => {
    const { pair } = await failedRefetch();
    expect(await pair.held()).toEqual(GOOD);
    const out = await pair.patchHistory((h) => ({ ...h, plays: [...h.plays, 4] }));
    expect(out).toEqual({ lib: { tracks: ["l"] }, hist: { tracks: ["a", "b"], plays: [1, 2, 3, 4] } });
    expect(await pair.held()).toEqual({ tracks: ["a", "b"], plays: [1, 2, 3, 4] });
  });

  it("a refresh past the retry window asks for the history half again, with no keystroke", async () => {
    const { pair, hists, advance } = await failedRefetch();
    await pair.held();
    expect(hists).toHaveLength(2); // inside the window: nothing yet
    advance(1_001);
    await Promise.race([pair.held(), flush()]);
    expect(hists).toHaveLength(3);
  });

  it("(control) before any half failed, held() starts nothing", async () => {
    const { pair, hists, libs } = harness();
    await Promise.race([pair.held(), flush()]);
    expect(hists).toHaveLength(0);
    expect(libs).toHaveLength(0);
  });
});
