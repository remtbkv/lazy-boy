// Lane 70804 (hand mutants over history-actions.ts): history_refresh charges "the rows its own
// head and delta reads returned" (history-actions.ts:162-165, finding 70146-7). Lanes 70199 and
// 70178 pin the head row and the 50-row read on stores of 60 and 100 plays, where a read's limit
// and its rows returned are the same number. Three reads stay unpinned there:
//  - a store with fewer plays than 50: the 50-row read returns fewer rows (mutant: charge `limit`,
//    :169 `deltaRows += limit;`),
//  - the read-on to HISTORY_DELTA_MAX when the 50 reach back to the held minute (mutant: that read
//    through store.searchHistory, uncharged, :202),
//  - the no-held-minute read of the newest min(added, 50) plays (mutant: uncharged, :186).
// Real lib code over the throwaway local store (tests/setup.ts); the gate and Spotify are
// stand-ins, after() runs its task at once.
import { describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ recent: [] as unknown[] }));

vi.mock("next/server", () => ({ after: (fn: () => unknown) => void fn() }));
vi.mock("next/navigation", () => ({ unstable_rethrow: () => {} }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));
vi.mock("@/lib/auth", () => ({}));
vi.mock("@/lib/require-user", async () => {
  const { ownerUid } = await import("./owner-store");
  return { requireActionUser: async () => ({ uid: ownerUid(), admin: true }) };
});
vi.mock("@/lib/session", () => ({
  getSpotify: async () => ({ recentlyPlayed: async () => state.recent, contextName: async () => null }),
}));

const { refreshHistoryAction } = await import("@/app/(app)/history-actions");
const { setBudgetMode, ledgerAdd } = await import("@/lib/db");
const { landedSyncTickRows } = await import("@/lib/read-costs");
const { ownerStore } = await import("./owner-store");
const { q } = await import("./lane8111-helpers");

const START = "2026-12-01T00:00:00.000Z";
const MIN0 = Math.floor(Date.parse(START) / 60000);
const rec = (i: number) => ({
  trackId: `t${i}`, name: `Song ${i}`, artist: "Artist", uri: `spotify:track:t${i}`, album: null, albumImage: null,
  durationMs: 60_000, playedAt: new Date(Date.parse(START) + i * 60_000).toISOString(), contextType: null, contextUri: null,
});

async function ledger(): Promise<{ calls: number; rows: number }> {
  const r = await q("SELECT coalesce(sum(calls), 0) AS calls, coalesce(sum(modeled_rows), 0) AS rows FROM usage_ledger WHERE reader = ?", ["history_refresh"]);
  return { calls: Number(r[0].calls), rows: Number(r[0].rows) };
}
async function chargedSince(from: { calls: number; rows: number }) {
  for (let i = 0; i < 100; i++) {
    const now = await ledger();
    if (now.calls > from.calls) return { calls: now.calls - from.calls, rows: now.rows - from.rows };
    await new Promise((r) => setTimeout(r, 20));
  }
  return { calls: 0, rows: 0 };
}

// The second case counts the first case's 10 plays and runs in the freeze mode the first case sets, and the third reads the usage_ledger table the first case creates, so the cases keep file order (70869-1).
describe("70804: history_refresh charges the rows each of its reads returned", { shuffle: false }, () => {
  it("10 plays, held minute = the newest: 1 head row + the 10 the 50-row read returned", async () => {
    await setBudgetMode("freeze");
    await ledgerAdd("lane70804_open", 0); // the ledger table exists before the first read of it
    expect(await ownerStore().recordPlays(Array.from({ length: 10 }, (_, i) => rec(i)))).toBe(10);
    const from = await ledger();
    const r = await refreshHistoryAction(null, 14, MIN0 + 9);
    expect(r.ok).toBe(true);
    expect(r.newPlays?.length).toBe(1);
    expect(await chargedSince(from)).toEqual({ calls: 1, rows: 1 + 10 });
  });

  it("60 plays at or after the held minute: 1 + 50 + the read-on's 70 rows", async () => {
    // Store: the 10 plays above (minutes 0-9) and 60 more at minutes 100-159. Held = minute 100,
    // so the 50-row read's oldest (minute 110) is still at or after it and the read goes on.
    expect(await ownerStore().recordPlays(Array.from({ length: 60 }, (_, i) => rec(100 + i)))).toBe(60);
    const from = await ledger();
    const r = await refreshHistoryAction(null, 14, MIN0 + 100);
    expect(r.ok).toBe(true);
    expect(r.historyBehind).toBe(false);
    expect(r.newPlays?.length).toBe(60);
    expect(await chargedSince(from)).toEqual({ calls: 1, rows: 1 + 50 + 70 });
  });

  it("no held minute, a harvest lands 20: the landed sync tick + the 20 plays read back", async () => {
    await setBudgetMode("normal");
    state.recent = Array.from({ length: 20 }, (_, i) => ({
      track: { id: `h${i}`, title: `Harvest ${i}`, artist: "Artist", uri: `spotify:track:h${i}`, durationMs: 60_000 },
      playedAt: new Date(Date.parse("2026-12-06T00:00:00.000Z") + i * 240_000).toISOString(),
      contextType: null,
      contextUri: null,
    }));
    try {
      const from = await ledger();
      const r = await refreshHistoryAction(null, 14, null);
      expect(r.added).toBe(20);
      expect(r.newPlays?.length).toBe(20);
      expect(await chargedSince(from)).toEqual({ calls: 1, rows: landedSyncTickRows() + 20 });
    } finally {
      state.recent = [];
    }
  });
});
