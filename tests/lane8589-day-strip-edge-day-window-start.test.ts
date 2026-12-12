// Lane 8589, finding 70115-1 (ported from lane 70115's lane70115-strip-edge-day.test.ts): the day
// strip's oldest card counted only part of its day. readDailyStats (src/lib/db.ts) started its
// window at the INSTANT `now - (days + 2) days` and dropped every row before it, so when fewer
// than `days` later days had plays, the local day holding that instant made the strip with only
// the plays after the instant's time of day, while readPlaysByDay counted the whole day. The Home
// payload builds its strip and its opening day from these two reads, so it disagreed with itself.
// The window now starts at the local midnight of that day.
//
// Real db.ts over the throwaway local store (tests/setup.ts); Date pinned.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayRecord } from "@/lib/db";
import { ownerStore } from "./owner-store";
import { resetStore } from "./adversarial/helpers";

const store = ownerStore();
// 10:00 AM in New York (EST, -300). now - 16 days = 2026-11-23T15:00Z, 10:00 AM on Nov 23 in
// New York, so the window starts at Nov 23's local midnight, 2026-11-23T05:00Z.
const NOW = new Date("2026-12-09T15:00:00.000Z");
const EDGE = "2026-11-23";

const rec = (id: string, playedAt: string): PlayRecord => ({
  trackId: id,
  name: `Song ${id}`,
  artist: "Artist",
  uri: `spotify:track:${id}`,
  album: null,
  albumImage: null,
  durationMs: 180_000,
  playedAt,
  contextType: null,
  contextUri: null,
});

const dayPlays = (rows: { plays: number }[]) => rows.reduce((n, r) => n + Number(r.plays), 0);

describe("70115-1: the strip's oldest card counts its whole day", () => {
  // 70475-22: the file's first store open and four plays, 0.8-1.0 s alone at load 45-49 (lane 70571; census 7.1 s), past the 10 s hook default in full runs.
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    await resetStore();
    // Nov 23 local: 9:00 AM (before the old cutoff's 10:00 AM) and 3:00 PM (after). Six hours
    // apart, so neither is a skip. Then two recent days. Three days with plays, fewer than 14.
    await store.recordPlays([
      rec("a", "2026-11-23T14:00:00.000Z"),
      rec("b", "2026-11-23T20:00:00.000Z"),
      rec("c", "2026-12-07T17:00:00.000Z"),
      rec("d", "2026-12-08T17:00:00.000Z"),
    ]);
  }, 60_000);
  afterEach(() => vi.useRealTimers());

  it("control: the day's rows hold both Nov 23 plays", async () => {
    expect(dayPlays(await store.getPlaysByDay(EDGE, -300))).toBe(2);
  });

  it("control: a play on the day before the window's first day stays off the strip", async () => {
    // Nov 22 at 11:00 PM in New York, one hour before the window's start.
    await store.recordPlays([rec("z", "2026-11-23T04:00:00.000Z")]);
    const strip = await store.getDailyStats(-300, 14);
    expect(strip.map((d) => d.day)).toEqual(["2026-12-08", "2026-12-07", EDGE]);
  });

  it("getDailyStats(-300, 14): the Nov 23 card agrees with getPlaysByDay for Nov 23", async () => {
    const strip = await store.getDailyStats(-300, 14);
    const card = strip.find((d) => d.day === EDGE);
    expect(card?.plays).toBe(dayPlays(await store.getPlaysByDay(EDGE, -300)));
  });

  it("getDailyStats(+330, 14): east of UTC the cut day's card is whole too", async () => {
    // now - 16 days = 8:30 PM on Nov 23 at +330; plays at 10:00 AM and 9:00 PM local that day.
    await resetStore();
    await store.recordPlays([rec("e", "2026-11-23T04:30:00.000Z"), rec("f", "2026-11-23T15:30:00.000Z")]);
    const strip = await store.getDailyStats(330, 14);
    expect(strip.find((d) => d.day === EDGE)?.plays).toBe(dayPlays(await store.getPlaysByDay(EDGE, 330)));
    expect(dayPlays(await store.getPlaysByDay(EDGE, 330))).toBe(2);
  });

  it("the Home payload: every card agrees with getPlaysByDay for that day", async () => {
    await store.setUserTzOffset(-300);
    const p = await store.rebuildHomePayload();
    expect(p.tzOffsetMinutes).toBe(-300);
    const got: Record<string, number> = {};
    const want: Record<string, number> = {};
    for (const d of p.daily) {
      got[d.day] = d.plays;
      want[d.day] = dayPlays(await store.getPlaysByDay(d.day, p.tzOffsetMinutes));
    }
    expect(got).toEqual(want);
  });

  it("the Home payload's opening day: its card and its rows agree when the edge day is the only one", async () => {
    await resetStore();
    await store.recordPlays([rec("a", "2026-11-23T14:00:00.000Z"), rec("b", "2026-11-23T20:00:00.000Z")]);
    await store.setUserTzOffset(-300);
    const p = await store.rebuildHomePayload();
    expect(p.initialDay).toBe(EDGE);
    expect(p.daily[0]?.plays).toBe(dayPlays(p.initialTracks));
  });
});
