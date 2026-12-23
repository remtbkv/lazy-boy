// Lane 71227 kill test: db.ts:1526-1531 (2f36d142) names each cached read's TTL, "does not expire
// for a day (`FROZEN_TTL_S`: "plays-by-day-frozen", like the two search payloads) or an hour
// (`LIVE_TTL_S`: "all-time-plays", "daily-stats", "plays-by-day-live", "stored-playlists")", and
// db.ts:2148-2151 bounds the library payload's staleness by "the cache entry's own `revalidate`
// (24 h)". No test read these values: moving "stored-playlists" to FROZEN_TTL_S or the library
// index to 7 days passed the whole vitest suite. This records each userCache wrapper's options
// at db.ts's load and pins the table.
// Landed by lane 71281 for finding 71227-2.
import { describe, expect, it, vi } from "vitest";

const seen = vi.hoisted(() => new Map<string, number>());
vi.mock("@/lib/user-cache", () => ({
  userCache: (name: string, fn: unknown, _keyParts: string[], opts: { revalidate: number }) => {
    seen.set(name, opts.revalidate);
    return fn;
  },
}));

describe("71227: each cached read's revalidate matches db.ts's TTL comment", () => {
  it("a day for plays-by-day-frozen and the two search payloads, an hour for the rest", async () => {
    await import("@/lib/db");
    console.log(`[71227] ${JSON.stringify(Object.fromEntries(seen))}`);
    expect(Object.fromEntries(seen)).toEqual({
      "plays-by-day-frozen": 86_400,
      "library-index": 86_400,
      "history-index": 86_400,
      // Lane 71485 (P3): one history segment, keyed by its version; the day is a garbage bound.
      "history-segment": 86_400,
      "all-time-plays": 3_600,
      "daily-stats": 3_600,
      "plays-by-day-live": 3_600,
      "stored-playlists": 3_600,
    });
  });
});
