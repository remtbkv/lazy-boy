// Lane 71076, finding 71076-1: held() answered the body its request fetched even when a patch that
// waited ahead of it on the same in-flight request had already replaced the payload in memory,
// against src/lib/search-pair.ts:74 "The history payload in memory, once its request answers".
// den-home sends held()'s newest play minute as refreshHistoryAction's sinceMinute
// (den-home.tsx:841-842), so the second refresh asked for plays the first had already patched in.
// Lane 71117 fixed it: held() re-reads `hist` after its await until it is unchanged.
// Known answer: refresh A's patch waits on the in-flight history request; refresh B's held() is
// called after it; when the request lands, A's patch applies first, and B must get the patched payload.
import { describe, expect, it } from "vitest";
import { SearchPair } from "@/lib/search-pair";
import { runAndCheck, type Case } from "./lane71076-sim";

type L = { tracks: string[] };
type H = { tracks: string[]; plays: number[] };

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}
const flush = async () => {
  for (let i = 0; i < 50; i++) await Promise.resolve();
};

describe("lane 71076: held() after a patch that waited ahead of it", () => {
  it("answers the patched payload in memory, not the fetched body", async () => {
    const lib = deferred<L | null>();
    const hist = deferred<H | null>();
    const pair = new SearchPair<L, H>({
      fetchLib: () => lib.promise,
      fetchHist: () => hist.promise,
      stored: () => ({ lib: null, hist: null }),
      onSettle: () => {},
      retryMs: 30_000,
      now: () => 1_000,
    });
    pair.load();
    const a = pair.patchHistory((h) => ({ ...h, plays: [99, ...h.plays] })); // refresh A's delta
    const b = pair.held(); // refresh B's sinceMinute read
    hist.resolve({ tracks: ["t"], plays: [1] });
    lib.resolve({ tracks: ["l"] });
    await flush();
    const pa = await a;
    const inMemory = await pair.held();
    expect(pa && pa !== "refetch" ? pa.hist.plays : null).toEqual([99, 1]);
    expect(inMemory?.plays).toEqual([99, 1]);
    expect((await b)?.plays).toEqual([99, 1]);
  });

  it("seed 71076 case 2, shrunk to load, patch, held: no H1s mismatch", async () => {
    const c: Case = { sLib: "null", sHist: "null", ev: [{ t: "load" }, { t: "patch", dup: false }, { t: "held" }] };
    const { fails } = await runAndCheck(c);
    expect(fails.filter((f) => f.label === "H1s")).toEqual([]);
  });
});
