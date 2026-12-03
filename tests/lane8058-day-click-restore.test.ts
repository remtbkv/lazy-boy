// 8040-1: a failed day click restores the highlight to the day selected before the click,
// which is not the day whose rows are on screen when the click before it was still loading.
// The arguments below are the ones den-home.tsx select() passes (at 74d3492):
//   :429 `const prev = selected;`  :455 `const req = ++dayReq.current;`
//   :468-469 `settleDayFetch(req, dayReq.current, prev, ...)`
// and :456-457 states the contract: "A failed fetch puts the highlight back on the day whose
// rows are still on screen".
// Lane 8058: the model above is den-home's own lines, so it was moved to the fixed call. select()
// no longer captures `prev`; it settles through settleDayClick with `shownDay`, the ref of the
// day whose rows are on screen. Scenario and expectations are the audit's, unchanged.
import { describe, expect, it } from "vitest";
import { settleDayClick, type DaySettle } from "@/lib/home-recovery";

type Rows = string[];

/** den-home's select() for two uncached days, reduced to the state it moves. */
function homeView() {
  let selected = "2026-11-28"; // X, its rows on screen
  let tracks: Rows = ["x-row"];
  let dayReq = 0;
  const shownDay = { current: selected };
  const pending = new Map<string, { req: number }>();
  const apply = (r: DaySettle<Rows>) => {
    if (r.kind === "show") tracks = r.rows;
    if (r.kind === "restore") selected = r.selected;
  };
  return {
    select(day: string) {
      selected = day;
      const req = ++dayReq;
      pending.set(day, { req });
    },
    resolve(day: string, rows: Rows) {
      const p = pending.get(day)!;
      apply(settleDayClick(p.req, dayReq, day, shownDay, { ok: true, rows }));
    },
    reject(day: string) {
      const p = pending.get(day)!;
      apply(settleDayClick(p.req, dayReq, day, shownDay, { ok: false }));
    },
    get state() {
      return { selected, tracks };
    },
  };
}

describe("8040-1: a failed day click after a superseded one", () => {
  it("one click that fails puts the highlight back on the day on screen (control)", () => {
    const v = homeView();
    v.select("2026-11-30");
    v.reject("2026-11-30");
    expect(v.state).toEqual({ selected: "2026-11-28", tracks: ["x-row"] });
  });

  it("click A, click B before A lands, A lands (superseded), B fails: the highlight returns to X, whose rows are shown", () => {
    const v = homeView();
    v.select("2026-11-30"); // A
    v.select("2026-12-01"); // B, while A is in flight
    v.resolve("2026-11-30", ["a-row"]); // superseded: A's rows are never shown
    v.reject("2026-12-01");
    // Expected by hand: rows on screen are X's, so the highlight goes back to X.
    expect(v.state).toEqual({ selected: "2026-11-28", tracks: ["x-row"] });
  });
});
