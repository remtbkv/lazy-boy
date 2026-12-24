// Lane 72733: the fresh-context review of branch fix/72720-history (head 8234695c). Rem's rule (call 2 A): a play
// counts on the day it STARTED, in the user's zone, everywhere the app shows a day; the store's start is the end
// less min(gap from the previous play's end, the song's length) (skip-rule.ts listenedMs, db.ts
// PLAY_START_SQL). Each block below was red at 8234695c. Real db.ts against the throwaway file store
// (tests/setup.ts) where a block reads the store; synthetic rows, no one's real history. Item 4 (the unique-song
// count) is tests/lane72733-unique-count-formula.test.ts.
import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/cache", async () => await import("./stubs/next-cache-faithful"));
vi.mock("next/server", async (orig) => ({ ...((await orig()) as object), after: () => {} }));

import type { PlayRecord } from "@/lib/db";
import { foldHandoff, judgeFinished, type HandoffAnswer, type HandoffTrack } from "@/lib/handoff";
import { buildDay, buildDays, type HistoryPayload } from "@/lib/history-days";
import { patchHistoryPayload } from "@/lib/history-patch";
import { mergeSegments } from "@/lib/history-segments";
import { addPlay, mergeSongsMax, mintBase, songPlays, type PlayRow } from "@/lib/optimistic-play";
import * as playDayModule from "@/lib/play-day";
import { HISTORY_INDEX_SHAPE, SEARCH_SET_SHAPE } from "@/lib/search-shape";
import { entriesFromSet, setBody, setOk, type SetEntry } from "@/app/(app)/home/search-set";
import { ownerStore } from "./owner-store";
import { resetStore } from "./adversarial/helpers";

const { MAX_RUN_S, canonicalZone, finishedPlayDay, isZoneName, playDay, playStartSec, zoneMemoSizes } = playDayModule;

const store = ownerStore();
const NY = "America/New_York";
const S = 1_000;
const minuteOf = (iso: string) => Math.floor(Date.parse(iso) / 60000);
const src = (rel: string) => fs.readFileSync(path.resolve(__dirname, "..", rel), "utf8");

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
const names = async (day: string, zone: string | number) =>
  (await store.getPlaysByDay(day, zone)).map((r) => r.name).sort();

describe("1: the mint files a finished song by the store's start (den-home's mint)", () => {
  it("an idle tab's start from last night: the morning's first song is today's", () => {
    // Nothing played since 10 PM (lastChangeAt); the first song runs 8:00:10-8:03:30 AM EST on Dec 24.
    const startAt = Date.parse("2026-12-24T03:00:00Z");
    const endedAt = Date.parse("2026-12-24T13:03:30Z");
    expect(finishedPlayDay(startAt, endedAt, 200 * S, NY)).toBe("2026-12-24");
  });

  // Lane 72745: both filed it yesterday, off the end's floored minute (00:03 less 200 s is 23:59:40).
  it("a play from 00:00:20 to 00:03:40 is today's, as the store files it", async () => {
    const startAt = Date.parse("2026-12-24T05:00:20Z");
    const endedAt = Date.parse("2026-12-24T05:03:40Z");
    expect(finishedPlayDay(startAt, endedAt, 200 * S, NY)).toBe("2026-12-24");
    // The store, with the previous play ending at the song's start.
    await resetStore();
    await store.recordPlays([rec("p", "2026-12-24T05:00:20.000Z", 180_000)]);
    await store.recordPlays([rec("q", "2026-12-24T05:03:40.000Z", 200_000)]);
    expect(await names("2026-12-24", NY)).toContain("Song q");
  }, 60_000);

  it("no start seen (the mount): the song's length, as the store runs a play with no predecessor", () => {
    expect(finishedPlayDay(null, Date.parse("2026-12-24T05:02:00Z"), 200 * S, NY)).toBe("2026-12-23");
  });

  it("den-home's mint asks finishedPlayDay, not the start it watched", () => {
    const home = src("src/app/(app)/home/den-home.tsx");
    expect(home).toMatch(/finishedPlayDay\(p\.startAt, endedAt, p\.durationMs, runtimeZone\(\)\) !== localToday/);
    expect(home).not.toMatch(/todayIn\(runtimeZone\(\), p\.startAt \?\? endedAt\)/);
  });
});

describe("2: the single history body carries the listened seconds", () => {
  beforeEach(async () => {
    await resetStore();
    await store.recordPlays([]);
  });

  it("a play from 23:58 to 00:03 EST stays on 2026-11-01 in the single body, as in the store", async () => {
    await store.recordPlays([rec("a", "2026-11-02T04:58:00.000Z", 180_000)]);
    await store.recordPlays([rec("b", "2026-11-02T05:03:00.000Z", 300_000)]);
    const h = (await store.getHistoryIndex(null)) as unknown as HistoryPayload;
    for (const day of ["2026-11-01", "2026-11-02"]) {
      expect(buildDay(h, day, NY).playRows.map((r) => r.name).sort(), day).toEqual(await names(day, NY));
    }
    expect(buildDay(h, "2026-11-01", NY).playRows.map((r) => r.name).sort()).toEqual(["Song a", "Song b"]);
  });

  it("the single body's shape moves, so a stored copy without the seconds is fetched again", () => {
    expect(HISTORY_INDEX_SHAPE).not.toBe("v3");
  });
});

describe("3: the stored search set keeps each play's seconds and catalog mark", () => {
  const entry: SetEntry = {
    key: "artist\nsong",
    name: "Song",
    artist: "Artist",
    image: null,
    album: null,
    playlists: [],
    plays: [
      { minute: minuteOf("2026-11-02T05:03:00Z"), source: "Mix", listenedS: 300 },
      { minute: minuteOf("2026-11-01T20:00:00Z"), source: null },
      { minute: minuteOf("2026-10-01T20:00:00Z"), source: null, catalog: true },
    ],
    fn: "song",
    fa: "artist",
  };

  it("round-trips listenedS and catalog", () => {
    const body = JSON.parse(JSON.stringify(setBody("u1", [entry], true)));
    expect(setOk(body)).toBe(true);
    expect(entriesFromSet(body)).toEqual([entry]);
  });

  it("an e1 body (minute, source pairs) is not read as this shape", () => {
    expect(SEARCH_SET_SHAPE).not.toBe("e1");
    const old = { u: "u1", k: true, images: [], albums: [], playlists: [], sources: [], e: [["Song", "Artist", "song", "artist", -1, -1, [], [5, -1]]] };
    expect(setOk(old)).toBe(false);
  });
});

describe("5: the mint merges the server's rows per song, never replaces the list", () => {
  const T0 = Date.parse("2026-12-14T13:00:00.000Z");
  const row = (name: string, plays: number, at: number): PlayRow => ({
    id: name,
    name,
    artist: "Artist",
    uri: `spotify:track:${name}`,
    album: null,
    albumImage: null,
    durationMs: 200_000,
    plays,
    lastPlayed: new Date(at).toISOString(),
    firstPlayed: new Date(T0 - 3_600_000).toISOString(),
    source: null,
  });

  it("A is higher on the server, B higher on screen: the mint of A keeps B's screen count", () => {
    const screen = [row("A", 2, T0 - 600_000), row("B", 5, T0 - 10_000)];
    const server = [row("A", 3, T0 - 2_000), row("B", 4, T0 - 300_000), row("C", 1, T0 - 900_000)];
    const base = mintBase(screen, server, [], "A", "Artist", T0);
    expect(base.basePlays).toBe(3);
    const view = addPlay(base.rows ? mergeSongsMax(screen, base.rows) : screen, row("A", 1, T0));
    expect(songPlays(view, "A", "Artist")).toBe(4);
    expect(songPlays(view, "B", "Artist")).toBe(5);
    expect(songPlays(view, "C", "Artist")).toBe(1);
  });

  it("den-home merges through mergeSongsMax", () => {
    const home = src("src/app/(app)/home/den-home.tsx");
    expect(home).toMatch(/addPlay\(base\.rows \? mergeSongsMax\(ts, base\.rows\) : ts, row\)/);
  });
});

describe("6a: one bound on a play's run, everywhere a day is read", () => {
  beforeEach(async () => {
    await resetStore();
    await store.recordPlays([]);
  });

  it("a run longer than the bound files at its end less the bound, in the store and the browser alike", async () => {
    expect(MAX_RUN_S).toBe(6 * 3600);
    expect(playStartSec(1000, MAX_RUN_S + 3600)).toBe(1000 * 60 - MAX_RUN_S);
    // A 7-hour track run in full from 23:00 EST on 2026-11-08 to 06:00 on 2026-11-09, after a short song. (Days of
    // their own: the cached day reads of block 2 are keyed on the same write marker after a reset.)
    await store.recordPlays([rec("s", "2026-11-09T04:00:00.000Z", 180_000)]);
    await store.recordPlays([rec("long", "2026-11-09T11:00:00.000Z", 7 * 3_600_000)]);
    const seg = await store.getHistoryManifest();
    const row = seg.segments.find(([s]) => s === "2026-11")!;
    const h = mergeSegments([(await store.getHistorySegment("2026-11", row[1]))!]);
    const days = buildDays(h, NY);
    for (const day of ["2026-11-08", "2026-11-09"]) {
      const server = await names(day, NY);
      expect((days.playRows.get(day) ?? []).map((r) => r.name).sort(), day).toEqual(server);
      expect(buildDay(h, day, NY).playRows.map((r) => r.name).sort(), day).toEqual(server);
    }
    expect(await names("2026-11-09", NY)).toContain("Song long");
  });
});

describe("6b: a repeat first seen paused is a new play only after the song ran out playing", () => {
  const T = 1_000_000_000;
  const song = (id: string, progressMs: number, isPlaying = true): HandoffAnswer => ({
    track: { id, title: id, artist: "x", albumImage: null },
    isPlaying,
    progressMs,
    durationMs: 200 * S,
    context: null,
  });
  function replay(polls: [number, HandoffAnswer][]) {
    let current: HandoffTrack | null = null;
    let lastChangeAt: number | null = null;
    const out: string[] = [];
    for (const [at, answer] of polls) {
      const f = foldHandoff(current, answer, at, lastChangeAt);
      current = f.current;
      lastChangeAt = f.lastChangeAt;
      if (f.finished) out.push(`${f.finished.p.id}:${judgeFinished(f.finished, at, true)}`);
    }
    return out;
  }

  it("paused at 198.5 s, then 'previous' leaves it paused at 0: still one play, as before call 1 A", () => {
    const polls: [number, HandoffAnswer][] = [];
    for (let t = 0; t <= 192 * S; t += 6 * S) polls.push([T + t, song("A", t)]);
    for (let t = 198 * S; t <= 240 * S; t += 6 * S) polls.push([T + t, song("A", 198_500, false)]);
    polls.push([T + 246 * S, song("A", 0, false)]);
    polls.push([T + 252 * S, song("A", 0, false)]);
    expect(replay(polls)).toEqual([]);
  });
});

describe("6d: zone names are canonical and the memos are bounded", () => {
  it("case variants name one zone", () => {
    expect(canonicalZone("america/new_york")).toBe(NY);
    expect(canonicalZone("AMERICA/NEW_YORK")).toBe(NY);
    expect(canonicalZone("Not/AZone")).toBeNull();
    expect(isZoneName("america/new_york")).toBe(true);
  });

  it("a thousand case variants leave the memos under their caps", () => {
    for (let i = 0; i < 1000; i++) {
      const z = [...NY].map((c, j) => ((i >> j % 10) & 1 ? c.toUpperCase() : c.toLowerCase())).join("");
      isZoneName(`${z}`);
      playDay(29_000_000 + i, 0, canonicalZone(z)!);
    }
    const sizes = zoneMemoSizes();
    expect(sizes.formats).toBeLessThanOrEqual(2);
    expect(sizes.names).toBeLessThanOrEqual(256);
  });

  it("tzDayZone canonicalizes the cookie and the stored zone", () => {
    expect(src("src/lib/tz.ts")).toMatch(/canonicalZone\(/);
  });
});

describe("6e: a patched play not yet ruled files at its end less the song's length", () => {
  it("listenedMs null: the fifth slot is the song's length, so 23:58-00:03 stays on 2026-11-01", () => {
    const empty = { images: [], albums: [], sources: [], tracks: [], plays: [] };
    const out = patchHistoryPayload(empty, [
      {
        name: "Song b",
        artist: "Artist",
        album: null,
        albumImage: null,
        durationMs: 300_000,
        lastPlayed: "2026-11-02T05:03:00.000Z",
        source: null,
        listenedMs: null,
      },
    ]);
    expect(out.plays).toEqual([[0, minuteOf("2026-11-02T05:03:00Z"), -1, 0, 300]]);
    expect(buildDay(out as HistoryPayload, "2026-11-01", NY).playRows.map((r) => r.name)).toEqual(["Song b"]);
  });
});
