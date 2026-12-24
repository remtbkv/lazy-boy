// Lane 72720, Rem's call 2 A (Dec 23, 2026; queue 8026-1, 8026-2): each play lands on the local day, in the user's own
// zone, on which it STARTED, across clock changes and for users outside New York; a play that runs past midnight
// stays on the day it started ("when the play started on a particular day, it should show it as played like for
// that day, even though then it transitioned into the next day"). A play's start is its end minute (played_at,
// floored) less the seconds it ran (listened_ms, rounded), so the store's SQL and the browser's grouping of the
// segments' fifth slot file it on the same day.
//
// Before: the store filed each play by its END, read at one fixed offset (today's) for every day of the window, so a
// play running past midnight moved to the next day and a play in the hour a clock change moves landed on the wrong
// day. Real: db.ts against the throwaway file store (tests/setup.ts); synthetic rows, no one's real history.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/cache", async () => await import("./stubs/next-cache-faithful"));
vi.mock("next/server", async (orig) => ({ ...((await orig()) as object), after: () => {} }));

import type { PlayRecord } from "@/lib/db";
import { buildDay, buildDays } from "@/lib/history-days";
import { mergeSegments } from "@/lib/history-segments";
import { dayStartSec, playDay } from "@/lib/play-day";
import { ownerStore } from "./owner-store";
import { resetStore } from "./adversarial/helpers";

const store = ownerStore();
const NY = "America/New_York";
const TOKYO = "Asia/Tokyo";
const minuteOf = (iso: string) => Math.floor(Date.parse(iso) / 60000);
const secOf = (iso: string) => Date.parse(iso) / 1000;

const rec = (id: string, playedAt: string, durationMs: number): PlayRecord => ({
  trackId: id,
  name: `Song ${id}`,
  artist: "Artist",
  uri: `spotify:track:${id}`,
  album: null,
  albumImage: null,
  durationMs,
  playedAt,
  contextType: null,
  contextUri: null,
});

async function names(day: string, zone: string | number): Promise<string[]> {
  return (await store.getPlaysByDay(day, zone)).map((r) => r.name).sort();
}

async function segmentPayload(seg: string) {
  const m = await store.getHistoryManifest();
  const row = m.segments.find(([s]) => s === seg);
  if (!row) throw new Error(`no manifest row for ${seg}`);
  const body = await store.getHistorySegment(seg, row[1]);
  if (!body) throw new Error(`no body for ${seg}`);
  return mergeSegments([body]);
}

describe("the day rule (lib/play-day.ts)", () => {
  it("New York's days across the fall-back change: 2026-11-01 runs 25 hours", () => {
    expect(dayStartSec("2026-11-01", NY)).toBe(secOf("2026-11-01T04:00:00Z"));
    expect(dayStartSec("2026-11-02", NY)).toBe(secOf("2026-11-02T05:00:00Z"));
    expect(dayStartSec("2026-03-08", NY)).toBe(secOf("2026-03-08T05:00:00Z"));
    expect(dayStartSec("2026-03-09", NY)).toBe(secOf("2026-03-09T04:00:00Z"));
  });

  it("a play that runs past midnight stays on the day it started, in New York and in Tokyo", () => {
    // Ended 00:03 EST 2026-11-02 after 300 s: started 23:58 on 2026-11-01.
    expect(playDay(minuteOf("2026-11-02T05:03:00Z"), 300, NY)).toBe("2026-11-01");
    // Ended 00:02 JST 2026-12-02 after 240 s: started 23:58 on 2026-12-01; the same at the fixed offset +540.
    expect(playDay(minuteOf("2026-12-01T15:02:00Z"), 240, TOKYO)).toBe("2026-12-01");
    expect(playDay(minuteOf("2026-12-01T15:02:00Z"), 240, 540)).toBe("2026-12-01");
    // Started at midnight exactly: the new day.
    expect(playDay(minuteOf("2026-11-02T05:03:00Z"), 180, NY)).toBe("2026-11-02");
  });

  it("the hour the clock change moves: 00:27 EDT on 2026-11-01 is 2026-11-01 in New York", () => {
    // At today's fixed offset (-300, EST) it read 23:27 on 2026-10-31.
    expect(playDay(minuteOf("2026-11-01T04:30:00Z"), 180, NY)).toBe("2026-11-01");
  });
});

describe("the store and the browser file each play on the day it started", () => {
  beforeEach(async () => {
    await resetStore();
    await store.recordPlays([]);
  });
  afterEach(() => vi.useRealTimers());

  async function newYorkNight() {
    // e: 00:27-00:30 EDT on 2026-11-01, the hour the change moves. a: 23:55-23:58 EST. b: 23:58-00:03, past
    // midnight. c: 00:03-00:10 on 2026-11-02. Each ran in full (min(end − previous end, duration)).
    await store.recordPlays([rec("e", "2026-11-01T04:30:00.000Z", 180_000)]);
    await store.recordPlays([rec("a", "2026-11-02T04:58:00.000Z", 180_000)]);
    await store.recordPlays([rec("b", "2026-11-02T05:03:00.000Z", 300_000)]);
    await store.recordPlays([rec("c", "2026-11-02T05:10:00.000Z", 420_000)]);
  }

  it("getPlaysByDay in New York: e, a and b on 2026-11-01, c on 2026-11-02", async () => {
    await newYorkNight();
    expect(await names("2026-10-31", NY)).toEqual([]);
    expect(await names("2026-11-01", NY)).toEqual(["Song a", "Song b", "Song e"]);
    expect(await names("2026-11-02", NY)).toEqual(["Song c"]);
    // A fixed offset files by the start too: at -300, e started 23:27 on 2026-10-31.
    expect(await names("2026-10-31", -300)).toEqual(["Song e"]);
    expect(await names("2026-11-01", -300)).toEqual(["Song a", "Song b"]);
  });

  it("getDailyStats in New York counts b on the day it started", async () => {
    await newYorkNight();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-02T17:00:00Z"));
    const daily = await store.getDailyStats(NY, 3);
    const byDay = Object.fromEntries(daily.map((d) => [d.day, d.plays]));
    expect(byDay["2026-11-01"]).toBe(3);
    expect(byDay["2026-11-02"]).toBe(1);
    expect(byDay["2026-10-31"] ?? 0).toBe(0);
  });

  it("the browser's grouping of the store's own segment gives the same days", async () => {
    await newYorkNight();
    const h = await segmentPayload("2026-11");
    const days = buildDays(h, NY);
    for (const day of ["2026-10-31", "2026-11-01", "2026-11-02"]) {
      const server = await names(day, NY);
      expect((days.playRows.get(day) ?? []).map((r) => r.name).sort(), day).toEqual(server);
      expect(buildDay(h, day, NY).playRows.map((r) => r.name).sort(), day).toEqual(server);
    }
  });

  it("a user in Tokyo: a play from 23:58 to 00:02 JST stays on 2026-12-01", async () => {
    await store.recordPlays([rec("f", "2026-12-01T15:02:00.000Z", 240_000)]);
    await store.recordPlays([rec("g", "2026-12-01T15:10:00.000Z", 480_000)]);
    expect(await names("2026-12-01", TOKYO)).toEqual(["Song f"]);
    expect(await names("2026-12-02", TOKYO)).toEqual(["Song g"]);
    const h = await segmentPayload("2026-12");
    expect(buildDay(h, "2026-12-01", TOKYO).playRows.map((r) => r.name)).toEqual(["Song f"]);
    expect(buildDay(h, "2026-12-02", TOKYO).playRows.map((r) => r.name)).toEqual(["Song g"]);
  });
});
