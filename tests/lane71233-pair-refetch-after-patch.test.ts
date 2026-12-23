// Lane 71233 (hand mutant P3 of src/lib/search-pair.ts): a new history request starts with no patch.
// search-pair.ts:38 "The latest patch of that request, so the settle builds from it and does not undo
// it." and :21-22 onSettle's `h` "is the history half as it arrived, with any patch a refresh made
// while the pair was in flight". load() resets `histPatched` when it starts a history request (:56);
// with that line dropped, a refetchHistory() after a patch settles the NEW request on the OLD request's
// patch, so the fresh body (the plays the refetch was for) never reaches onSettle. Known answers; no
// React, no network.
// Closes finding 71233-1 (search-pair.ts:56 held by no test); landed by lane 71271.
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

describe("lane 71233 P3: a refetch after a patch settles on the new body", () => {
  it("refetchHistory() after patchHistory(): the second settle hands over the refetched payload", async () => {
    const libs: ReturnType<typeof deferred<L | null>>[] = [];
    const hists: ReturnType<typeof deferred<H | null>>[] = [];
    const settled: (H | null)[] = [];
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
      onSettle: (_s, h) => void settled.push(h),
      retryMs: 30_000,
      now: () => 1_000,
    });

    pair.load();
    libs[0].resolve({ tracks: ["l"] });
    hists[0].resolve({ tracks: ["a"], plays: [1] });
    await flush();
    expect(settled).toEqual([{ tracks: ["a"], plays: [1] }]); // control: the first settle

    const patched = await pair.patchHistory((h) => ({ ...h, plays: [...h.plays, 2] }));
    expect(patched).not.toBeNull();

    pair.refetchHistory(); // historyBehind: drop the half and fetch it again
    expect(hists).toHaveLength(2);
    const fresh: H = { tracks: ["a", "b"], plays: [1, 2, 3] };
    hists[1].resolve(fresh);
    await flush();

    process.stdout.write(`lane71233 P3 settles: ${JSON.stringify(settled)}\n`);
    expect(settled).toHaveLength(2);
    expect(settled[1]).toEqual(fresh);
    expect(await pair.held()).toEqual(fresh);
  });
});
