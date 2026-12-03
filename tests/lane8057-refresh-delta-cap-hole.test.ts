// Lane 8026, finding 8026-4: refreshHistoryAction answers the client's held minute with at most
// the newest 50 plays (history-actions.ts, `store.searchHistory("", 50)` filtered `>=` the held
// minute), and den-home patches that delta into the in-memory payload and then holds its newest
// minute. A hidden Home tab runs no refresh (den-home.tsx:893-896, :1022-1025) and catches up with
// ONE refresh when it is looked at again, so more than 50 plays while it was hidden leave the
// older ones out of the patched payload for the visit: Home's memory days (any day older than the
// newest) and search miss them. Real lib code over the throwaway local store (tests/setup.ts);
// the gate and the Spotify client are stand-ins, freeze mode keeps the harvest off.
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
const { patchHistoryPayload } = await import("@/lib/history-patch");
const { buildDays } = await import("@/lib/history-days");

const MIN = (isoZ: string) => Math.floor(Date.parse(isoZ) / 60000);
const rec = (i: number, playedAt: string) => ({
  trackId: `t${i}`, name: `Song ${i}`, artist: "Artist", uri: `spotify:track:t${i}`, album: null, albumImage: null,
  durationMs: 60_000, playedAt, contextType: null, contextUri: null,
});

describe("8026-4: a catch-up refresh after more than 50 hidden plays", () => {
  it("patches every play newer than the held minute into the payload", async () => {
    await setBudgetMode("freeze");
    const store = ownerStore();
    // What the tab held when it went hidden: one play at 20:00Z Dec 2.
    await store.recordPlays([rec(0, "2026-12-02T20:00:00.000Z")]);
    const held = { images: [], albums: [], sources: [], tracks: [["Song 0", "Artist", -1, -1, 200_000]] as [string, string, number, number, number][], plays: [[0, MIN("2026-12-02T20:00:00Z"), -1]] as [number, number, number][] };
    // While hidden: 60 plays 22:00-22:59Z Dec 2, then one at 01:00Z Dec 3 (the cron tick stores them).
    const later = Array.from({ length: 60 }, (_, i) => rec(i + 1, `2026-12-02T22:${String(i).padStart(2, "0")}:30.000Z`));
    later.push(rec(61, "2026-12-03T01:00:00.000Z"));
    expect(await store.recordPlays(later)).toBe(61);

    const r = await refreshHistoryAction(null, 14, held.plays[0][1]);
    const patched = patchHistoryPayload(held, r.newPlays ?? []);
    const d = buildDays(patched, 0);
    expect(d.newest).toBe("2026-12-03");
    // Dec 2 is older than the newest day, so Home answers it from memory: 1 + 60 plays.
    expect(d.playRows.get("2026-12-02")?.length).toBe(61);
  });
});
