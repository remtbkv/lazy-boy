// Lane 71758 (continued by 71830), lane 71756 finding 1 (Rem, 5:50 AM): after "See all", the
// 2-minute refresh reads a 14-day strip (history-actions REFRESH_STRIP_DAYS) and den-home merges it
// with keepOlderCards, which keeps only held cards older than the answer's oldest. On 71754's port
// line the refresh's window began at the instant now - 16 days, so its oldest card was that day
// cut part way, and it replaced the complete card the strip held. The review's scenario: play days
// every second day for 20 days, 13 plays each from 10:00 to 22:00 UTC, now 17:00 UTC; the Nov 29
// card dropped from 13 plays / 2,600,000 ms to 6 / 1,200,000. On the landed line the window starts
// at the local midnight of its oldest day (readDailyStats, converge's finding 70115-1), so the
// card is whole; this pins it, per card, plays and ms.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ownerStore } from "./owner-store";
import { play, resetStore } from "./adversarial/helpers";
import { keepOlderCards } from "@/lib/day-strip";

const store = ownerStore();
const DAY = 86_400_000;
const NOW = Date.parse("2026-12-15T17:00:00.000Z");
let n = 0;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  await resetStore();
  await store.setUserTzOffset(0);
});
afterEach(() => vi.useRealTimers());

describe("71756 F1: the refresh's oldest card on an extended strip is a whole day", () => {
  it("every second day for 20 days, 13 plays hourly 10:00-22:00 UTC: Nov 29 stays 13 plays, 2,600,000 ms", { timeout: 60_000 }, async () => {
    const recs = [];
    for (const k of [2, 4, 6, 8, 10, 12, 14, 16, 18, 20]) {
      const day = new Date(NOW - k * DAY).toISOString().slice(0, 10);
      for (let h = 10; h <= 22; h++) recs.push(play(`k${n++ % 7}`, `${day}T${String(h).padStart(2, "0")}:00:00.000Z`, 200_000));
    }
    await store.recordPlays(recs);
    const held = await store.getDailyStats(0, 100000); // what "See all" put up
    const fresh = await store.getDailyStats(0, 14); // refreshHistoryAction's REFRESH_STRIP_DAYS
    const after = keepOlderCards(fresh, held);
    const card = (list: typeof after, day: string) => list.find((d) => d.day === day);
    console.log(`71756-1 fresh oldest=${JSON.stringify(fresh[fresh.length - 1])} after Nov 29=${JSON.stringify(card(after, "2026-11-29"))}`);
    expect(held).toHaveLength(10);
    expect(card(held, "2026-11-29")).toMatchObject({ plays: 13, durationMs: 2_600_000 });
    expect(card(after, "2026-11-29"), "the merged strip's Nov 29 card").toMatchObject({ plays: 13, durationMs: 2_600_000 });
    expect(after.map((d) => [d.day, d.plays, d.durationMs])).toEqual(held.map((d) => [d.day, d.plays, d.durationMs]));
  });
});
