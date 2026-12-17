// Lane 71217, finding 71153-2 (lane 71153's hand mutant 4a of src/lib/search-pair.ts): held() waits on
// the history request `hist` holds when its wait ends. A refetchHistory() (a refresh whose delta
// could not cover the plays since the held payload) drops the history half and starts a new request
// while held() still waits on the old one; when the old request then fails (null), held() must wait
// on the new request and answer its payload, not the superseded null. Mutant 4a
// (`if (this.hist === p || v === null) return v;`) answered null and the suite stayed green.
// Distinct from 70900-1 (a refetch inside the retry window that starts no fetch). Known answers;
// no React, no network.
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
    retryMs: 30_000,
    now: () => 1_000,
  });
  return { pair, libs, hists };
}

describe("lane 71217: held() across a refetchHistory() whose superseded request fails", () => {
  it("answers the new request's payload, not the superseded request's null", async () => {
    const { pair, libs, hists } = harness();
    pair.load(); // both halves in flight: d1 is hists[0]
    const held = pair.held(); // waits on d1
    pair.refetchHistory(); // drops d1, starts d2
    expect(hists).toHaveLength(2);
    expect(libs).toHaveLength(1);

    const x: H = { tracks: ["x"], plays: [7] };
    hists[0].resolve(null); // the superseded request fails
    await flush();
    hists[1].resolve(x);
    libs[0].resolve({ tracks: ["l"] });

    const got = await held;
    process.stdout.write(`lane71217 held() answered: ${JSON.stringify(got)}\n`);
    expect(got).toEqual(x);
  });
});
