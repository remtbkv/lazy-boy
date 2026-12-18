// Lane 71532, finding 71011-1 (decided by lane 71590, DECIDED.md: comment the 0000-9999 domain in buildDays, output
// unchanged). Known answer pinning today's behavior so the comment and the code stay matched: inside the years
// 0000-9999 a day key is the YYYY-MM-DD local date; outside them toISOString writes an expanded year, and the
// 10-character slice keeps "+YYYYYY-MM", a month (cases shrunk from lane 71011's seed 71011). If buildDays starts
// keying such a play by its date, this test fails: update the domain comment in src/lib/history-days.ts with it.
import { describe, expect, it } from "vitest";
import { buildDays, type HistoryPayload } from "@/lib/history-days";

const one = (plays: HistoryPayload["plays"]): HistoryPayload => ({
  images: [], albums: [], sources: ["src0"], tracks: [["song", "art", -1, -1, 0]], plays,
});
const MIN = (isoZ: string) => Math.floor(Date.parse(isoZ) / 60000);

describe("71011-1: buildDays day keys inside and outside the years 0000-9999", () => {
  it("the domain's edge days are whole dates", () => {
    const d = buildDays(one([[0, MIN("9999-12-31T23:59:00Z"), 0], [0, MIN("0000-01-01T00:00:00Z"), 0]]), 0);
    expect(d.newest).toBe("9999-12-31");
    expect([...d.rows.keys()]).toEqual(["9999-12-31", "0000-01-01"]);
  });
  it("outside the domain the key is a month: +010000-01-01 and +010000-01-31 share one key", () => {
    // 4223414880 = +010000-01-31T00:00Z, 4223371680 = +010000-01-01T00:00Z
    const d = buildDays(one([[0, 4223414880, 0], [0, 4223371680, 0]]), 0);
    expect(d.newest).toBe("+010000-01");
    expect([...d.rows.keys()]).toEqual(["+010000-01"]);
    expect(d.rows.get("+010000-01")![0].plays).toBe(2);
  });
});
