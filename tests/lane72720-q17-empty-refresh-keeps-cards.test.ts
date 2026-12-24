// Lane 72720, Rem's call 17 A (finding 70155-12): after "See all", a refresh that brings no counted play keeps the
// older day cards already shown. The refresh reads a 16-calendar-day window (db.ts readDailyStats, days + 2); a user
// whose plays in it are all skips gets `daily: []`, and keepOlderCards used to take that as the whole strip.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { keepOlderCards, refreshWindowStart } from "@/lib/day-strip";

const card = (day: string, plays = 1) => ({ day, plays, uniqueTracks: plays, durationMs: plays * 1000 });

describe("72720 Q17: an empty refresh keeps the older cards", () => {
  it("the window's first day is 16 days before local today", () => {
    expect(refreshWindowStart("2026-12-23")).toBe("2026-12-07");
    expect(refreshWindowStart("2026-03-10")).toBe("2026-02-22");
  });

  it("keeps every held card older than the window, drops a held card inside it", () => {
    // "See all" put up three old cards; a provisional today card sits inside the window.
    const held = [card("2026-12-23"), card("2026-11-30", 4), card("2026-11-02", 2), card("2026-10-15", 7)];
    const out = keepOlderCards([], held, refreshWindowStart("2026-12-23"));
    expect(out.map((d) => d.day)).toEqual(["2026-11-30", "2026-11-02", "2026-10-15"]);
    expect(out[0]).toBe(held[1]);
  });

  it("a non-empty answer is unchanged by the window", () => {
    const held = [card("2026-12-20"), card("2026-11-30")];
    const fresh = [card("2026-12-21", 3)];
    expect(keepOlderCards(fresh, held, "2026-12-07")).toEqual([fresh[0], held[0], held[1]]);
  });

  it("den-home passes the refresh window to keepOlderCards", () => {
    const src = fs.readFileSync(path.resolve(__dirname, "..", "src/app/(app)/home/den-home.tsx"), "utf8");
    expect(src).toMatch(/setDaily\(\(cur\) => keepOlderCards\(strip, cur, windowStart\)\)/);
    expect(src).toMatch(/const windowStart = refreshWindowStart\(/);
  });
});
