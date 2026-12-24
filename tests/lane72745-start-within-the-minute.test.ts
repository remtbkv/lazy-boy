// Lane 72745 (found comparing Home's days with the store's plays): a play is filed on the local day it STARTED
// (Rem, Dec 23, 2026, call 2 A), but the start was read as its end's MINUTE less the seconds it ran, up to 59 s
// early: a song that started at 12:00:09 AM and ended at 12:04:45 AM read as 11:59:24 PM and showed on the day
// before, in the day card, the day's list, the search's day scope and the row Home adds as the song ends.
// Real: db.ts against the throwaway file store (tests/setup.ts); synthetic rows, no one's real history.
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/cache", async () => await import("./stubs/next-cache-faithful"));
vi.mock("next/server", async (orig) => ({ ...((await orig()) as object), after: () => {} }));

import type { PlayRecord } from "@/lib/db";
import { buildDay, buildDays, type HistoryPayload } from "@/lib/history-days";
import { patchHistoryPayload } from "@/lib/history-patch";
import { mergeSegments } from "@/lib/history-segments";
import { dayOf, finishedPlayDay, playStartOf } from "@/lib/play-day";
import { ownerStore } from "./owner-store";
import { resetStore } from "./adversarial/helpers";

const store = ownerStore();
const NY = "America/New_York";
const MIDNIGHT = Date.parse("2026-12-02T05:00:00.000Z"); // 12:00 AM on Dec 2 in New York
const [DEC1, DEC2] = ["2026-12-01", "2026-12-02"];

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

// before: started 11:55:29.500 PM. after: started 12:00:09.600 AM, 9.6 s past midnight, ended 12:04:45.900 AM.
const BEFORE = rec("before", "2026-12-02T04:59:29.500Z", 240_000);
const AFTER = rec("after", "2026-12-02T05:04:45.900Z", 276_300);

describe("a play that started in the first minute after midnight is filed on the new day", () => {
  beforeEach(async () => {
    await resetStore();
    await store.recordPlays([BEFORE]);
    await store.recordPlays([AFTER]);
  });

  it("the day's list and the day card (the store)", async () => {
    expect((await store.getPlaysByDay(DEC2, NY)).map((r) => r.name)).toEqual(["Song after"]);
    expect((await store.getPlaysByDay(DEC1, NY)).map((r) => r.name)).toEqual(["Song before"]);
    const cards = (await store.getDailyStats(NY, 100_000)).map((d) => [d.day, d.plays]);
    expect(cards).toEqual([[DEC2, 1], [DEC1, 1]]);
  });

  it("the days built in the browser, from the segments and from the single body", async () => {
    const m = await store.getHistoryManifest();
    const bodies = await Promise.all(m.segments.map(([seg, v]) => store.getHistorySegment(seg, v)));
    const single = (await store.getHistoryIndex(null)) as HistoryPayload;
    for (const hist of [mergeSegments(bodies.map((b) => b!)), single]) {
      expect(buildDay(hist, DEC2, NY).playRows.map((r) => r.name)).toEqual(["Song after"]);
      expect(buildDays(hist, NY).playRows.get(DEC1)!.map((r) => r.name)).toEqual(["Song before"]);
    }
  });
});

describe("the same start on Home's other paths", () => {
  it("a play patched in by a refresh, ruled or not yet ruled", () => {
    const EMPTY = { images: [], albums: [], sources: [], tracks: [], plays: [] };
    for (const listenedMs of [276_300, null]) {
      const row = { name: "Song after", artist: "Artist", album: null, albumImage: null, durationMs: 276_300, lastPlayed: AFTER.playedAt, source: null, listenedMs };
      const hist = patchHistoryPayload(EMPTY, [row]) as HistoryPayload;
      expect([...buildDays(hist, NY).playRows.keys()]).toEqual([DEC2]);
    }
  });

  it("the row Home adds as the song ends", () => {
    expect(finishedPlayDay(Date.parse(BEFORE.playedAt), Date.parse(AFTER.playedAt), 276_300, NY)).toBe(DEC2);
  });

  it("every second a play can end on: a start at midnight or later is the new day, 1 ms earlier the old one", () => {
    for (let s = 0; s < 60; s++) {
      const end = MIDNIGHT + 240_000 + s * 1000 + 250;
      const at = (startMs: number) => dayOf(playStartOf(new Date(end).toISOString(), end - startMs), NY);
      expect([s, at(MIDNIGHT), at(MIDNIGHT + 1), at(MIDNIGHT - 1)]).toEqual([s, DEC2, DEC2, DEC1]);
    }
  });

  it("a play that started and ended inside one minute stays on that minute's day", () => {
    expect(dayOf(playStartOf("2026-12-02T05:00:50.000Z", 30_000), NY)).toBe(DEC2);
    expect(dayOf(playStartOf("2026-12-02T05:00:20.000Z", 30_000), NY)).toBe(DEC1);
  });
});
