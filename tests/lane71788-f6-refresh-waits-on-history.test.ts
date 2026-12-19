// Lane 71788, finding 71783-F6: every refresh waited on an unanswered history request. doRefresh awaited the history
// request before it called the server, to send the newest minute memory holds as `since`, and the request has no
// timeout: while one hung (a phone changing networks mid-request), the mount's refresh, its 4 s echo, every song change,
// the timer and a return to the tab queued behind it, so the Today card and its rows did not move. The fix: the
// refresh waits for the history request for at most HELD_WAIT_MS, then goes on with the visit's last good payload or
// none (`since` null, which asks for no delta); the delta's patch waits the same. On the port line the wait sat in
// den-home's doRefresh; on land (converge/final) the history request lives in src/lib/search-pair.ts SearchPair, so
// the wait and this test are there (land 71758), with SearchPairDeps.heldWaitMs shortening it. Harness as
// tests/lane71788-f3-failed-history-refetch.test.ts. Known answers; no React, no network.
import { describe, expect, it } from "vitest";
import { HELD_WAIT_MS, SearchPair } from "@/lib/search-pair";

type L = { tracks: string[] };
type H = { tracks: string[]; plays: number[] };

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}
const flush = () => new Promise((r) => setTimeout(r, 0));
const HUNG = Symbol("hung");
/** `p`'s answer, or HUNG when it has not answered in `ms` (far past the pair's wait). */
const within = <T,>(p: Promise<T>, ms = 400) =>
  Promise.race([p, new Promise<typeof HUNG>((r) => setTimeout(() => r(HUNG), ms))]);

const GOOD: H = { tracks: ["a", "b"], plays: [1, 2, 3] };
const WAIT = 30;

function harness() {
  const libs: ReturnType<typeof deferred<L | null>>[] = [];
  const hists: ReturnType<typeof deferred<H | null>>[] = [];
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
    onSettle: () => {},
    retryMs: 1_000,
    heldWaitMs: WAIT,
  });
  return { pair, libs, hists };
}

/** A visit whose first pair landed GOOD, then a history refetch (a moved segment) that never answers. */
async function hungRefetch() {
  const h = harness();
  h.pair.load();
  h.libs[0].resolve({ tracks: ["l"] });
  h.hists[0].resolve(GOOD);
  await flush();
  h.pair.refetchHistory();
  expect(h.hists).toHaveLength(2);
  return h;
}

describe("71783-F6: a refresh waits at most the held wait on an unanswered history request", () => {
  it("the wait is 5 s in the app", () => {
    expect(HELD_WAIT_MS).toBe(5_000);
  });

  it("a first history request that hangs: the refresh goes on with nothing held (`since` null)", async () => {
    const { pair } = harness();
    pair.load();
    expect(await within(pair.held())).toBeNull();
  });

  it("a refetch that hangs: the refresh goes on with the visit's last good payload", async () => {
    const { pair } = await hungRefetch();
    expect(await within(pair.held())).toEqual(GOOD);
  });

  it("the delta's patch waits the same, and lands in the last good payload", async () => {
    const { pair } = await hungRefetch();
    const out = await within(pair.patchHistory((h) => ({ ...h, plays: [...h.plays, 4] })));
    expect(out).toEqual({ lib: { tracks: ["l"] }, hist: { tracks: ["a", "b"], plays: [1, 2, 3, 4] } });
  });

  it("(control) a history request that answers inside the wait still gives the refresh its body", async () => {
    const { pair, hists } = harness();
    pair.load();
    const held = pair.held();
    setTimeout(() => hists[0].resolve(GOOD), WAIT / 3);
    expect(await within(held)).toEqual(GOOD);
  });
});
