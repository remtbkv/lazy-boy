// Lane 8590 (finding 70118-2, test ported from lane 70118's audit). getClientLoadSpeed's `opens`
// is "the most recent OPENS_PER_PAGE opens of each page, newest first", but it sorted by the id
// of the row each open was LAST seen at. A view's visit-ms is filed when the view is left, so a
// Home tab held open for hours listed above later opens and took one of the ten slots. It now
// sorts by `at` (the observation time of the open's first row), ties by row id.
// The real recordClientMetrics and getClientLoadSpeed against the throwaway local file
// tests/setup.ts points the store at. No fetch, no Spotify, no network.
import { beforeEach, describe, expect, it } from "vitest";
import { getClientLoadSpeed, recordClientMetrics, type ClientMetricInput } from "@/lib/db";
import { resetStore } from "./adversarial/helpers";

const MIN = 60_000;
const H = 60 * MIN;

/** One view's row as metrics-client.ts files it: `pv:<id>` on the front of meta. No `at` = an
 *  old client's row, stamped with the beacon's arrival. */
function row(session: string, pv: string, event: string, at?: number, value?: number): ClientMetricInput {
  return { session, page: "/home", event, value: value ?? null, meta: `pv:${pv}`, at };
}

beforeEach(async () => {
  await resetStore();
});

describe("70118-2: the open list is the most recent opens, newest first", () => {
  it("a long-held tab's late visit-ms does not move its open above later opens", async () => {
    const now = Date.now();
    // Tab A opens Home 3 h ago and stays open; tab B opens Home 2 h ago and closes a minute later.
    await recordClientMetrics([row("tabA", "a", "pageview", now - 3 * H), row("tabA", "a", "lcp", now - 3 * H, 900)]);
    await recordClientMetrics([row("tabB", "b", "pageview", now - 2 * H), row("tabB", "b", "lcp", now - 2 * H, 400)]);
    await recordClientMetrics([row("tabB", "b", "visit-ms", now - 2 * H + MIN, 60_000)]);
    // Tab A closes later: its visit-ms arrives last.
    await recordClientMetrics([row("tabA", "a", "visit-ms", now - 1 * H, 7_200_000)]);

    const { opens } = await getClientLoadSpeed("aaaaaaaaaaaa");
    expect(opens.map((o) => o.parts.lcp)).toEqual([400, 900]);
    const ats = opens.map((o) => Date.parse(o.at));
    expect(ats).toEqual([...ats].sort((x, y) => y - x));
  });

  it("the ten slots go to the ten most recent opens", async () => {
    const now = Date.now();
    await recordClientMetrics([row("held", "h", "pageview", now - 5 * H), row("held", "h", "lcp", now - 5 * H, 1)]);
    for (let i = 0; i < 10; i++) {
      const at = now - 4 * H + i * 5 * MIN;
      await recordClientMetrics([row(`s${i}`, `v${i}`, "pageview", at), row(`s${i}`, `v${i}`, "lcp", at, 100 + i)]);
    }
    await recordClientMetrics([row("held", "h", "visit-ms", now - MIN, 18_000_000)]);

    const lcps = (await getClientLoadSpeed("aaaaaaaaaaaa")).opens.map((o) => o.parts.lcp);
    expect(lcps).toEqual([109, 108, 107, 106, 105, 104, 103, 102, 101, 100]);
  });

  it("control: one tab's opens in order are listed newest first", async () => {
    const now = Date.now();
    await recordClientMetrics([
      row("t", "x", "pageview", now - 2 * H),
      row("t", "x", "lcp", now - 2 * H, 1),
      row("t", "x", "visit-ms", now - H, 5),
      row("t", "y", "pageview", now - H),
      row("t", "y", "lcp", now - H, 2),
    ]);
    expect((await getClientLoadSpeed("aaaaaaaaaaaa")).opens.map((o) => o.parts.lcp)).toEqual([2, 1]);
  });

  it("control: an old client's opens sharing one arrival ts keep row order, newest first", async () => {
    // No `at`: every row of the beacon gets the same arrival stamp, so only the row id orders them.
    await recordClientMetrics([
      row("old", "x", "pageview"),
      row("old", "x", "lcp", undefined, 1),
      row("old", "y", "pageview"),
      row("old", "y", "lcp", undefined, 2),
      row("old", "z", "pageview"),
      row("old", "z", "lcp", undefined, 3),
    ]);
    const { opens } = await getClientLoadSpeed("aaaaaaaaaaaa");
    expect(new Set(opens.map((o) => o.at)).size).toBe(1);
    expect(opens.map((o) => o.parts.lcp)).toEqual([3, 2, 1]);
  });
});
