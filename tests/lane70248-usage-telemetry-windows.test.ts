// Lane 70248 (finding 70210-2, from audit lane 70210's tests/lane70210-usage-telemetry-windows.test.ts).
// tests/usage-telemetry.test.ts holds the settle-one-by-one shape but its stubs ignore their
// arguments, so the ledger's day window and the Spotify breakdown's 24 h (the page's "last 24h ·
// by source") were free to change. Same stub style; each stub records what its read was asked for.
import { beforeEach, describe, expect, it, vi } from "vitest";

const asked = vi.hoisted(() => ({ ledger: [] as unknown[], spotify: [] as unknown[] }));
vi.mock("@/lib/db", () => ({
  readLedger: async (days: number) => (asked.ledger.push(days), [{ day: "2026-12-09", reader: "day_strip", calls: 1, modeledRows: 9 }]),
  getClientLoadSpeed: async () => ({ pages: [], opens: [], errors: [] }),
  getSpotifyCallBreakdown: async (hours: number) => (asked.spotify.push(hours), [{ source: "cron", calls: 3 }]),
  getRecentlyPlayedQuotaWindows: async () => [],
  readBudgetDay: async () => [],
}));

const { loadUsageTelemetry } = await import("@/app/(app)/usage/telemetry");

describe("loadUsageTelemetry's windows", () => {
  beforeEach(() => {
    asked.ledger.length = 0;
    asked.spotify.length = 0;
  });

  it("reads the ledger for the page's day count and Spotify calls for 24 h", async () => {
    await loadUsageTelemetry(14, "aaaaaaaaaaaa");
    await loadUsageTelemetry(3, "aaaaaaaaaaaa");
    expect(asked.ledger).toEqual([14, 3]);
    expect(asked.spotify).toEqual([24, 24]);
  });

  // Control: what the two reads return reaches the page unflagged. Neither window mutant changes
  // that, so it must stay green on both.
  it("control: each read is made once and its rows come back unflagged", async () => {
    const t = await loadUsageTelemetry(14, "aaaaaaaaaaaa");
    expect(asked.ledger).toHaveLength(1);
    expect(asked.spotify).toHaveLength(1);
    expect(t.ledger).toEqual([{ day: "2026-12-09", reader: "day_strip", calls: 1, modeledRows: 9 }]);
    expect(t.spotifyCalls).toEqual([{ source: "cron", calls: 3 }]);
    expect(t.down.ledger).toBe(false);
    expect(t.down.spotifyCalls).toBe(false);
  });
});
