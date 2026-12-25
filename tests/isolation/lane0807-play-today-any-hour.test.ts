// cached-reads.test.ts and lane70217-cached-read-epoch.test.ts read "today" from the store and need a
// play on it. Their play was clamped to end at 00:00:30 UTC, and a play sits on the day it started,
// so both failed from midnight UTC (7:00 PM Eastern) until minutes later. playToday() is what they
// use now: here the real store, read at each minute that broke, has the play on that day.
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("next/server", () => ({ after: () => {} }));

import { forUserAt } from "@/lib/db";
import { A, playToday, useUserFiles } from "./user-dbs";

const SONG_MS = 200_000;
const TIMES = ["00:00:00.000", "00:00:40.000", "00:01:00.000", "00:03:50.000", "00:08:19.000", "00:08:21.000", "00:11:39.000", "12:00:00.000", "23:59:59.999"];

beforeAll(() => {
  useUserFiles();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("playToday: the play is on today at any time of day", () => {
  for (const [i, time] of TIMES.entries()) {
    it(`${time} UTC`, async () => {
      vi.useFakeTimers({ toFake: ["Date"], now: Date.parse(`2026-12-25T${time}Z`) });
      const { day, playedAt } = playToday(SONG_MS);
      expect(day).toBe("2026-12-25");
      const s = forUserAt(A, `today-${i}`);
      const base = { artist: "a", album: null, albumImage: null, durationMs: SONG_MS, contextType: null, contextUri: null };
      await s.recordPlays([{ ...base, trackId: "t8", name: "today's song", uri: "spotify:track:t8", playedAt }]);
      expect((await s.getPlaysByDay(day, 0)).map((t) => t.name)).toEqual(["today's song"]);
    });
  }
});
