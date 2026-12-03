// Lane 8057, finding 8026-4, the ceiling half: refreshHistoryAction reads past its first 50 rows
// only up to 1,000 (the held minute comes from the browser, so the read stays bounded). When more
// plays than that are newer than the held minute, it returns no delta and `historyBehind`, and
// den-home makes the pair drop and refetch the history payload (SearchPair.refetchHistory).
// Control: a full 50 whose oldest row sits in the held minute reads on, finds only older plays
// below it, and returns the 50 without `historyBehind`. Real lib code over the throwaway local store (tests/setup.ts); the gate
// and the Spotify client are stand-ins, freeze mode keeps the harvest off.
import { describe, expect, it, vi } from "vitest";

vi.mock("next/server", () => ({ after: () => {} }));
vi.mock("next/navigation", () => ({ unstable_rethrow: () => {} }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));
vi.mock("@/lib/auth", () => ({}));
vi.mock("@/lib/require-user", async () => {
  const { ownerUid } = await import("./owner-store");
  return { requireActionUser: async () => ({ uid: ownerUid(), admin: true }) };
});
vi.mock("@/lib/session", () => ({
  getSpotify: async () => ({ recentlyPlayed: async () => [], contextName: async () => null }),
}));

const { refreshHistoryAction } = await import("@/app/(app)/history-actions");
const { setBudgetMode } = await import("@/lib/db");
const { ownerStore } = await import("./owner-store");
const { SearchPair } = await import("@/lib/search-pair");

const MIN = (isoZ: string) => Math.floor(Date.parse(isoZ) / 60000);
const rec = (i: number, playedAt: string) => ({
  trackId: `t${i}`, name: `Song ${i}`, artist: "Artist", uri: `spotify:track:t${i}`, album: null, albumImage: null,
  durationMs: 60_000, playedAt, contextType: null, contextUri: null,
});
// One play a minute from `start`, 60 s songs back to back (none a skip).
const minutes = (from: number, n: number, startIso: string) =>
  Array.from({ length: n }, (_, k) => rec(from + k, new Date(Date.parse(startIso) + k * 60_000).toISOString()));

describe("8026-4 ceiling: more new plays than one refresh carries", () => {
  it("1,000 plays newer than the held minute: no delta, historyBehind", async () => {
    await setBudgetMode("freeze");
    const store = ownerStore();
    await store.recordPlays([rec(0, "2026-12-01T00:00:00.000Z")]);
    expect(await store.recordPlays(minutes(1, 1000, "2026-12-01T01:00:00.000Z"))).toBe(1000);
    const r = await refreshHistoryAction(null, 14, MIN("2026-12-01T00:00:00Z"));
    expect(r.ok).toBe(true);
    expect(r.historyBehind).toBe(true);
    expect(r.newPlays).toBeNull();
  });

  it("control: a full 50 reaching back to the held minute is the whole delta, not behind", async () => {
    // Runs after the 1,001 plays above are stored (same file, same store): plays older than the
    // held minute exist below the 50, so the second read runs and filters them out.
    await setBudgetMode("freeze");
    const store = ownerStore();
    // Held minute 05:00Z; 50 plays at 05:00-05:49Z, the oldest in the held minute itself.
    await store.recordPlays(minutes(0, 50, "2026-12-02T05:00:00.000Z"));
    const r = await refreshHistoryAction(null, 14, MIN("2026-12-02T05:00:00Z"));
    expect(r.historyBehind).toBe(false);
    expect(r.newPlays?.length).toBe(50);
  });

  it("SearchPair.refetchHistory drops the held history and settles on the refetched body", async () => {
    type P = { tracks: string[]; v: number };
    let n = 0;
    const settles: (P | null)[] = [];
    const pair = new SearchPair<P, P>({
      fetchLib: async () => ({ tracks: ["l"], v: 0 }),
      fetchHist: async () => ({ tracks: ["h"], v: ++n }),
      stored: () => ({ lib: null, hist: null }),
      onSettle: (_s, h) => settles.push(h),
      retryMs: 30_000,
      now: () => 1_000,
    });
    pair.load();
    expect((await pair.held())?.v).toBe(1);
    pair.refetchHistory();
    expect((await pair.held())?.v).toBe(2);
    await new Promise((r) => setTimeout(r, 0));
    expect(settles.map((h) => h?.v)).toEqual([1, 2]);
  });
});
