// Lane 71031, finding 70992-5: once the history payload has landed, a click on All time is
// answered from memory like the other days (COMMON.md:44 "Switching days is instant: no route
// change, no fetch"). rowsFromMemory is den-home's decision: rows = no fetch, null = the click
// fetches. buildAllTime is the all-time list grouped out of the payload, checked against what
// readAllTimePlays (db.ts) returns for the same plays.
import { describe, expect, it } from "vitest";
import { buildDays, iso, type HistoryPayload } from "@/lib/history-days";
import * as memoryRows from "@/app/(app)/home/memory-rows";

const m = (s: string) => Date.parse(s) / 60000;

// Newest first, as the payload is. Track 0 and track 3 are one song under two ids (same
// identity, different case); track 2 is heard only from a catalog (backfill) import.
const HIST: HistoryPayload = {
  images: ["img-a", "img-b"],
  albums: ["alb-a", "alb-b"],
  sources: ["Mix", "Album B", "Backfill"],
  tracks: [
    ["Alpha", "Ann", 0, 0, 200000],
    ["Beta", "Bob", 1, 1, 0],
    ["Gamma", "Cy", -1, -1, 180000],
    ["alpha", "ANN", 0, 0, 200000],
  ],
  plays: [
    [1, m("2026-12-10T12:00:00Z"), 1],
    [0, m("2026-12-10T11:00:00Z"), 0],
    [2, m("2026-12-09T10:00:00Z"), 2, 1],
    [0, m("2026-12-09T09:00:00Z"), 1, 1],
    [3, m("2026-12-08T08:00:00Z"), 1],
    [1, m("2026-12-08T07:00:00Z"), 0],
    [2, m("2026-12-07T06:00:00Z"), 2, 1],
  ],
};

const mem = buildDays(HIST, 0);
const allTime = [
  { id: "x", name: "X", artist: "Y", uri: "", album: null, albumImage: null, durationMs: null,
    plays: 1, lastPlayed: iso(m("2026-12-10T12:00:00Z")), firstPlayed: iso(m("2026-12-10T12:00:00Z")),
    source: null },
];

describe("rowsFromMemory: which clicks fetch", () => {
  it("answers All time from memory once the payload has landed (no fetch)", () => {
    expect(memoryRows.rowsFromMemory(mem, allTime, "all")).toBe(allTime);
  });

  it("still fetches All time before the payload lands", () => {
    expect(memoryRows.rowsFromMemory(null, null, "all")).toBeNull();
  });

  it("keeps the day rules: past days from memory, the newest day from the server", () => {
    expect(mem.newest).toBe("2026-12-10");
    expect(memoryRows.rowsFromMemory(mem, allTime, "2026-12-08")).toEqual(mem.rows.get("2026-12-08"));
    expect(memoryRows.rowsFromMemory(mem, allTime, "2026-12-01")).toEqual([]);
    expect(memoryRows.rowsFromMemory(mem, allTime, "2026-12-10")).toBeNull();
  });
});

describe("buildAllTime: the all-time list out of the payload", () => {
  it("counts every play by song identity, catalog plays included, in the server's order", () => {
    const rows = memoryRows.buildAllTime(HIST);
    expect(rows.map((r) => [r.name, r.plays])).toEqual([
      ["Alpha", 3],
      ["Beta", 2],
      ["Gamma", 2],
    ]);
    const [alpha, beta, gamma] = rows;
    expect(alpha.lastPlayed).toBe(iso(m("2026-12-10T11:00:00Z")));
    expect(alpha.firstPlayed).toBe(iso(m("2026-12-08T08:00:00Z")));
    // Source from the latest non-catalog play; a song heard only from catalog keeps its own.
    expect(alpha.source).toBe("Mix");
    expect(beta.source).toBe("Album B");
    expect(gamma.source).toBe("Backfill");
    expect(alpha).toMatchObject({ artist: "Ann", album: "alb-a", albumImage: "img-a", durationMs: 200000 });
    expect(beta.durationMs).toBeNull();
    expect(gamma.album).toBeNull();
  });

  it("skips an unresolvable track ref and caps the list", () => {
    const hist: HistoryPayload = { ...HIST, plays: [[9, m("2026-12-11T00:00:00Z"), 0], ...HIST.plays] };
    expect(memoryRows.buildAllTime(hist).map((r) => r.name)).toEqual(["Alpha", "Beta", "Gamma"]);
    expect(memoryRows.buildAllTime(hist, 2).map((r) => r.name)).toEqual(["Alpha", "Beta"]);
    expect(memoryRows.ALL_TIME_LIMIT).toBe(300);
  });

  // Lane 71183, findings 71171-2 and 71035-5: two catalog plays newest, so an older catalog
  // play cannot lock out the real play behind them (memory-rows.ts:36's `catalog !== 1 &&`).
  it("takes the source from a real play behind two newer catalog plays", () => {
    const hist: HistoryPayload = {
      images: [], albums: [], sources: ["Backfill new", "Backfill old", "Real"],
      tracks: [["Delta", "Dee", -1, -1, 0]],
      plays: [
        [0, m("2026-12-10T12:00:00Z"), 0, 1],
        [0, m("2026-12-09T12:00:00Z"), 1, 1],
        [0, m("2026-12-08T12:00:00Z"), 2],
      ],
    };
    const [delta] = memoryRows.buildAllTime(hist);
    expect(delta.plays).toBe(3);
    expect(delta.source).toBe("Real");
  });

  it("breaks a plays and last-played tie by name, as ORDER BY t.name ASC does", () => {
    const t = m("2026-12-10T12:00:00Z");
    const hist: HistoryPayload = {
      images: [], albums: [], sources: [],
      tracks: [["b", "Z", -1, -1, 0], ["B", "Y", -1, -1, 0], ["a", "X", -1, -1, 0]],
      plays: [[0, t, -1], [1, t, -1], [2, t, -1]],
    };
    expect(memoryRows.buildAllTime(hist).map((r) => r.name)).toEqual(["B", "a", "b"]);
  });
});
