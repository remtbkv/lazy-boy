// Lane 8113 (finding 8085-1, from lane 8085's probe-8040-1-shown.test.ts): the case
// lane8058-day-click-restore.test.ts lacks. Click A, A lands and shows; click B, B fails: the
// highlight must go back to A, whose rows are on screen. Passes when settleDayClick moves
// `shown` on a shown answer.
// Lane 8174 (finding 8150-1, from lane 8150's probe8150-shown-two-fails.test.ts): click C after
// B failed, and C fails too: the highlight must still go back to A. Fails when a failed answer
// moves `shown` to its own day (B, whose rows never loaded).
import { expect, it } from "vitest";
import { settleDayClick, type DaySettle } from "@/lib/home-recovery";

it("A shows, then B fails: the highlight returns to A", () => {
  let selected = "2026-11-28";
  let tracks = ["x-row"];
  let dayReq = 0;
  const shownDay = { current: selected };
  const apply = (r: DaySettle<string[]>) => {
    if (r.kind === "show") tracks = r.rows;
    if (r.kind === "restore") selected = r.selected;
  };
  selected = "2026-11-30";
  const a = ++dayReq;
  apply(settleDayClick(a, dayReq, "2026-11-30", shownDay, { ok: true, rows: ["a-row"] }));
  selected = "2026-12-01";
  const b = ++dayReq;
  apply(settleDayClick(b, dayReq, "2026-12-01", shownDay, { ok: false }));
  expect({ selected, tracks }).toEqual({ selected: "2026-11-30", tracks: ["a-row"] });
});

it("A shows, B fails, C fails: the highlight returns to A both times", () => {
  let selected = "2026-11-28";
  let tracks = ["x-row"];
  let dayReq = 0;
  const shownDay = { current: selected };
  const apply = (r: DaySettle<string[]>) => {
    if (r.kind === "show") tracks = r.rows;
    if (r.kind === "restore") selected = r.selected;
  };
  selected = "2026-11-30";
  const a = ++dayReq;
  apply(settleDayClick(a, dayReq, "2026-11-30", shownDay, { ok: true, rows: ["a-row"] }));
  selected = "2026-12-01";
  const b = ++dayReq;
  apply(settleDayClick(b, dayReq, "2026-12-01", shownDay, { ok: false }));
  expect({ selected, tracks }).toEqual({ selected: "2026-11-30", tracks: ["a-row"] });
  selected = "2026-12-02";
  const c = ++dayReq;
  apply(settleDayClick(c, dayReq, "2026-12-02", shownDay, { ok: false }));
  expect({ selected, tracks }).toEqual({ selected: "2026-11-30", tracks: ["a-row"] });
});
