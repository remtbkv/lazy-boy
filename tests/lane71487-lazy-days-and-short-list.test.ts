// Lane 71487, P3d (multi-user PLAN §9.2): Home builds only the day it shows, and the search list paints 50 rows at
// a time. lazyDays (memory-rows.ts) answers den-home's day reads through buildDay, one day at a time, and
// rowsFromMemory answers the same rows through it as through buildDays. The window helpers (den-home.tsx) are the
// pure half of the result list: 50 rows first, 50 more each time the sentinel under the list scrolls into view.
// Codex review item 14: half-open day and month bounds, a later source in another month, local midnight, a local
// day split across two UTC month segments, and an offset change. F1 from tests/fixtures/history-f1*.ts.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import * as denHome from "@/app/(app)/home/den-home";
import * as memoryRows from "@/app/(app)/home/memory-rows";
import { buildDay, buildDays, type HistoryPayload } from "@/lib/history-days";
import { mergeSegments, segmentOfMinute, SEGMENT_CATALOG, type HistorySegment } from "@/lib/history-segments";
import { F1_SINGLE_BODY, f1Segment, type F1Segment } from "./fixtures/history-f1-segments";

const { rowsFromMemory } = memoryRows;
// Read off the module so a missing export fails its own cases, not the whole file's import.
const lazyDays = (memoryRows as unknown as { lazyDays: typeof memoryRows.lazyDays }).lazyDays;
const win = denHome as unknown as {
  RESULT_PAGE: number;
  shownResults: typeof denHome.shownResults;
  growWindow: typeof denHome.growWindow;
};

const minuteOf = (iso: string) => Math.floor(Date.parse(iso) / 60000);
const F1_MERGED = (): HistoryPayload => {
  const seg = (s: F1Segment, v: number) => f1Segment(s, "aaaaaaaaaaaa", `7.${v}`) as HistorySegment;
  return mergeSegments([seg("2026-11", 3), seg("2026-10", 2), seg(SEGMENT_CATALOG as F1Segment, 1)]);
};
const F1_SINGLE = (): HistoryPayload => JSON.parse(F1_SINGLE_BODY) as HistoryPayload;
const dayAt = (minute: number, off: number) => new Date((minute + off) * 60000).toISOString().slice(0, 10);

/** Every local day the payload's plays fall on at `off`, plus the day before and after each (empty days). */
function daysOf(hist: HistoryPayload, off: number): string[] {
  const out = new Set<string>();
  for (const [, m] of hist.plays) for (const d of [-1440, 0, 1440]) out.add(dayAt(m + d, off));
  return [...out].sort();
}

describe("lazyDays answers what buildDays answers (F1)", () => {
  for (const [name, make] of [["merged segments", F1_MERGED], ["single body", F1_SINGLE]] as const) {
    for (const off of [-240, 0, 540]) {
      it(`${name}, offset ${off}: rowsFromMemory, rows and playRows equal for every day`, () => {
        const hist = make();
        const eager = buildDays(hist, off);
        const lazy = lazyDays(hist, off);
        expect(lazy.newest).toBe(eager.newest);
        for (const day of daysOf(hist, off)) {
          expect(rowsFromMemory(lazy, null, day)).toEqual(rowsFromMemory(eager, null, day));
          expect(lazy.rows.get(day)).toEqual(eager.rows.get(day));
          expect(lazy.playRows.get(day)).toEqual(eager.playRows.get(day));
        }
        expect(rowsFromMemory(lazy, [], "all")).toEqual(rowsFromMemory(eager, [], "all"));
      });
    }
  }

  it("F1 at -240: 2026-10-31 spans both UTC month segments, p5 p3 p2 p1, grouped A 2, C 1, B 1", () => {
    const lazy = lazyDays(F1_MERGED(), -240);
    expect(lazy.newest).toBe("2026-11-15");
    const rows = rowsFromMemory(lazy, null, "2026-10-31")!;
    expect(rows.map((r) => [r.name, r.plays])).toEqual([["Song A", 2], ["Song C", 1], ["Song B", 1]]);
    const plays = lazy.playRows.get("2026-10-31")!;
    expect(plays.map((r) => r.lastPlayed)).toEqual([
      "2026-11-01T00:12:00.000Z", // p5
      "2026-11-01T00:00:00.000Z", // p3 (minute of 00:00:30)
      "2026-10-31T23:53:00.000Z", // p2
      "2026-10-31T23:50:00.000Z", // p1
    ]);
    expect(new Set(plays.map((r) => segmentOfMinute(minuteOf(r.lastPlayed))))).toEqual(new Set(["2026-10", "2026-11"]));
    // The newest day is the server's (it can be short the last minutes); skipped p4 and p7 appear nowhere.
    expect(rowsFromMemory(lazy, null, "2026-11-15")).toBeNull();
    expect(lazy.playRows.get("2026-11-15")!.map((r) => r.lastPlayed)).toEqual(["2026-11-15T10:00:00.000Z"]);
  });

  it("a day with no plays answers undefined from both maps, as buildDays' do, and [] from rowsFromMemory", () => {
    const lazy = lazyDays(F1_MERGED(), -240);
    expect(lazy.rows.get("2026-11-03")).toBeUndefined();
    expect(lazy.playRows.get("2026-11-03")).toBeUndefined();
    expect(rowsFromMemory(lazy, null, "2026-11-03")).toEqual([]);
  });

  it("an empty payload: newest null, rowsFromMemory null", () => {
    const lazy = lazyDays({ images: [], albums: [], sources: [], tracks: [], plays: [] }, 0);
    expect(lazy.newest).toBeNull();
    expect(rowsFromMemory(lazy, null, "2026-11-01")).toBeNull();
  });
});

describe("Codex item 14: bounds, a later source in another month, offsets", () => {
  it("local midnight is the first minute of its day (half-open [midnight, next midnight)) at offset 0", () => {
    const lazy = lazyDays(F1_MERGED(), 0);
    // A play lands on the day it STARTED (lane 72720, Rem's call 2 A): p3 ends at 2026-11-01T00:00 (minute floor of
    // 00:00:30Z) after 200 s, so it started at 2026-10-31T23:56:40Z and stays on 2026-10-31; p5 ends at 00:12 after
    // 600 s and started at 00:02, on 2026-11-01.
    expect(lazy.playRows.get("2026-11-01")!.map((r) => r.lastPlayed)).toEqual(["2026-11-01T00:12:00.000Z"]);
    expect(lazy.playRows.get("2026-10-31")!.map((r) => r.lastPlayed)).toEqual([
      "2026-11-01T00:00:00.000Z",
      "2026-10-31T23:53:00.000Z",
      "2026-10-31T23:50:00.000Z",
    ]);
    const m0 = minuteOf("2026-11-01T00:00:00.000Z");
    expect([segmentOfMinute(m0 - 1), segmentOfMinute(m0)]).toEqual(["2026-10", "2026-11"]);
  });

  it("plays at local midnight and a minute before it, at -300 and -240", () => {
    for (const off of [-300, -240]) {
      const mid = minuteOf("2026-11-02T00:00:00.000Z") - off; // local midnight starting 2026-11-02
      // Each lands on the day it started (lane 72720, call 2 A): Late started at midnight exactly (ended 2 min
      // later after 120 s); Early ended at midnight after 100 s, so it started on 2026-11-01.
      const hist: HistoryPayload = {
        images: [], albums: [], sources: [],
        tracks: [["Late", "X", -1, -1, 0], ["Early", "X", -1, -1, 0]],
        plays: [[0, mid + 2, -1, 0, 120], [1, mid, -1, 0, 100]],
      };
      const lazy = lazyDays(hist, off);
      expect(lazy.playRows.get("2026-11-02")!.map((r) => r.name)).toEqual(["Late"]);
      expect(lazy.playRows.get("2026-11-01")!.map((r) => r.name)).toEqual(["Early"]);
      expect(buildDay(hist, "2026-11-02", off).playRows.map((r) => r.name)).toEqual(["Late"]);
    }
  });

  it("a later source in another month: October's grouped row shows the song's newest source (November's)", () => {
    const seg = (s: string, sources: string[], plays: [number, number, number, number][]): HistorySegment => ({
      v: "7.1", u: "aaaaaaaaaaaa", seg: s, n: plays.length, images: [], albums: [], sources,
      tracks: [["Song A", "Artist 1", -1, -1, 200000]], plays,
    });
    const hist = mergeSegments([
      seg("2026-11", ["Radio"], [[0, minuteOf("2026-11-03T15:00:00.000Z"), 0, 200]]),
      seg("2026-10", ["Mix"], [[0, minuteOf("2026-10-20T15:00:00.000Z"), 0, 200]]),
    ]);
    for (const off of [-240, 0]) {
      const eager = buildDays(hist, off);
      const lazy = lazyDays(hist, off);
      // Fresh payload object each time, so the first lazy read is the one that builds the source memo.
      const first = lazyDays(mergeSegments([
        seg("2026-11", ["Radio"], [[0, minuteOf("2026-11-03T15:00:00.000Z"), 0, 200]]),
        seg("2026-10", ["Mix"], [[0, minuteOf("2026-10-20T15:00:00.000Z"), 0, 200]]),
      ]), off);
      expect(first.rows.get("2026-10-20")![0].source).toBe("Radio");
      expect(lazy.rows.get("2026-10-20")![0].source).toBe("Radio");
      expect(lazy.playRows.get("2026-10-20")![0].source).toBe("Mix");
      expect(lazy.rows.get("2026-10-20")).toEqual(eager.rows.get("2026-10-20"));
    }
  });

  it("an offset change (DST, -240 to -300): each offset's lookup answers that offset's buildDays", () => {
    const hist = F1_MERGED();
    const at240 = lazyDays(hist, -240);
    const at300 = lazyDays(hist, -300);
    for (const day of daysOf(hist, -300).concat(daysOf(hist, -240))) {
      expect(at300.rows.get(day)).toEqual(buildDays(hist, -300).rows.get(day));
      expect(at300.playRows.get(day)).toEqual(buildDays(hist, -300).playRows.get(day));
      expect(at240.rows.get(day)).toEqual(buildDays(hist, -240).rows.get(day));
    }
    // At -300 p5, p3, p2 and p1 are 19:12, 19:00, 18:53 and 18:50 on Oct 31 local: the same day as at -240.
    expect(at300.playRows.get("2026-10-31")!.length).toBe(4);
  });
});

// ---- 30,000 plays, seed 71487 --------------------------------------------------------------------------------
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function seeded(n: number, seed: number): HistoryPayload {
  const r = mulberry32(seed);
  const tracks: HistoryPayload["tracks"] = [];
  for (let i = 0; i < 1500; i++) {
    // Every 50th track repeats an earlier song in another case: one song under two ids.
    const base = i % 50 === 49 ? tracks[i - 7] : null;
    tracks.push(base ? [base[0].toUpperCase(), base[1].toLowerCase(), -1, -1, 0] : [`Song ${i}`, `Artist ${i % 97}`, i % 40, i % 30, 150000 + (i % 90) * 1000]);
  }
  const plays: HistoryPayload["plays"] = [];
  let m = minuteOf("2026-12-18T00:00:00.000Z");
  for (let i = 0; i < n; i++) {
    m -= Math.floor(r() * 31); // 0..30 minutes back, ties included
    const t = Math.floor(r() * tracks.length);
    const src = r() < 0.2 ? -1 : Math.floor(r() * 20);
    plays.push(r() < 0.05 ? [t, m, src, 1] : [t, m, src, 0, 120]);
  }
  return {
    images: Array.from({ length: 40 }, (_, i) => `img${i}`),
    albums: Array.from({ length: 30 }, (_, i) => `alb${i}`),
    sources: Array.from({ length: 20 }, (_, i) => `src${i}`),
    tracks,
    plays,
  };
}

/** The payload with its plays behind a proxy that counts every index read. */
function counted(hist: HistoryPayload): { hist: HistoryPayload; reads: () => number; reset: () => void } {
  let reads = 0;
  const plays = new Proxy(hist.plays, {
    get(target, prop, recv) {
      if (typeof prop === "string" && /^\d+$/.test(prop)) reads++;
      return Reflect.get(target, prop, recv);
    },
  });
  return { hist: { ...hist, plays }, reads: () => reads, reset: () => (reads = 0) };
}

describe("one day reads the day's plays plus two binary searches (30,000 plays, seed 71487)", () => {
  const N = 30000;
  const base = seeded(N, 71487);
  const OFF = -300;
  const BOUND_PROBES = 2 * Math.ceil(Math.log2(N)); // 30
  // The plays buildDay reads: those that ended on the day, plus those that ended within the payload's longest run
  // (120 s here) after it, which may have started on it (lane 72720, call 2 A: a play lands on the day it started).
  const playsOn = (h: HistoryPayload, day: string) => {
    const m0 = Date.parse(`${day}T00:00:00Z`) / 60000 - OFF;
    return h.plays.filter(([, m]) => m >= m0 && m * 60 < (m0 + 1440) * 60 + 120).length;
  };
  const DAY = dayAt(base.plays[15000][1], OFF);
  const OTHER = dayAt(base.plays[2000][1], OFF);

  it("the seeded history is what the case assumes", () => {
    expect(base.plays.length).toBe(N);
    expect(playsOn(base, DAY)).toBeGreaterThan(20);
    expect(playsOn(base, DAY)).toBeLessThan(400);
    expect(DAY).not.toBe(OTHER);
  });

  it("buildDay, memo warm: at most the day's plays + 2·⌈log2 N⌉ reads", () => {
    const c = counted(base);
    buildDay(c.hist, OTHER, OFF); // the first call builds the "From" memo: one pass over every play
    c.reset();
    const got = buildDay(c.hist, DAY, OFF);
    expect(c.reads()).toBeLessThanOrEqual(playsOn(base, DAY) + BOUND_PROBES);
    expect(got.rows).toEqual(buildDays(base, OFF).rows.get(DAY));
  });

  it("lazyDays: creating it reads the head only; one day reads its plays + 2·⌈log2 N⌉; a second read of it reads none", () => {
    const c = counted(base);
    const lazy = lazyDays(c.hist, OFF);
    expect(c.reads()).toBeLessThan(10);
    lazy.rows.get(OTHER); // warms the "From" memo
    c.reset();
    const rows = rowsFromMemory(lazy, null, DAY);
    expect(c.reads()).toBeLessThanOrEqual(playsOn(base, DAY) + BOUND_PROBES);
    c.reset();
    const again = lazy.playRows.get(DAY);
    expect(rowsFromMemory(lazy, null, DAY)).toBe(rows);
    expect(c.reads()).toBe(0);
    const eager = buildDays(base, OFF);
    expect(rows).toEqual(eager.rows.get(DAY));
    expect(again).toEqual(eager.playRows.get(DAY));
  });

  it("every 10th day of the seeded history: lazyDays equals buildDays", () => {
    const eager = buildDays(base, OFF);
    const lazy = lazyDays(base, OFF);
    expect(lazy.newest).toBe(eager.newest);
    const days = [...eager.playRows.keys()];
    expect(days.length).toBeGreaterThan(200);
    for (let i = 0; i < days.length; i += 10) {
      expect(lazy.rows.get(days[i])).toEqual(eager.rows.get(days[i]));
      expect(lazy.playRows.get(days[i])).toEqual(eager.playRows.get(days[i]));
    }
  });
});

describe("Home builds only the day it shows (den-home.tsx)", () => {
  const src = readFileSync(join(process.cwd(), "src/app/(app)/home/den-home.tsx"), "utf8");
  it("the day list reads lazyDays, and no buildDays call is left", () => {
    expect(src).toMatch(/useMemo\(\(\) => \(history \? lazyDays\(history\) : null\), \[history\]\)/);
    expect(src).not.toMatch(/buildDays\(/);
  });
});

// ---- The result list's window ---------------------------------------------------------------------------------
describe("the search result list paints 50 rows, then 50 more per sentinel (den-home.tsx)", () => {
  const groups = Array.from({ length: 400 }, (_, i) => ({ i }));
  const START = { key: "", painted: 50 };

  it("a 400-match query paints 50 rows, and 400 once the sentinel has scrolled into view until the end", () => {
    expect(win.RESULT_PAGE).toBe(50);
    const key = "songs\na\n";
    let w = START;
    expect(win.shownResults(groups, w, key)).toHaveLength(50);
    w = win.growWindow(w, key, groups.length);
    expect(win.shownResults(groups, w, key)).toHaveLength(100);
    let steps = 1;
    while (win.shownResults(groups, w, key).length < groups.length && steps < 100) {
      w = win.growWindow(w, key, groups.length);
      steps++;
    }
    expect(steps).toBe(7);
    expect(win.shownResults(groups, w, key)).toEqual(groups);
    // Past the end it stays at the list's length.
    expect(win.shownResults(groups, win.growWindow(w, key, groups.length), key)).toHaveLength(400);
  });

  it("a new query (or mode, or day scope) starts again at 50; a list under 50 paints whole", () => {
    let w = START;
    for (let i = 0; i < 3; i++) w = win.growWindow(w, "songs\na\n", groups.length);
    expect(win.shownResults(groups, w, "songs\na\n")).toHaveLength(200);
    expect(win.shownResults(groups, w, "songs\nab\n")).toHaveLength(50);
    expect(win.shownResults(groups, w, "artists\na\n")).toHaveLength(50);
    expect(win.shownResults(groups.slice(0, 30), START, "songs\nzz\n")).toHaveLength(30);
    expect(win.growWindow(START, "songs\nzz\n", 30).painted).toBe(30);
  });

  it("den-home renders the window, not every match, with a sentinel under it", () => {
    const src = readFileSync(join(process.cwd(), "src/app/(app)/home/den-home.tsx"), "utf8");
    expect(src).not.toMatch(/\{groups\.map\(/);
    expect(src).toMatch(/\{shown\.map\(\(g, i\) =>/);
    expect(src).toMatch(/new IntersectionObserver\(/);
  });
});
