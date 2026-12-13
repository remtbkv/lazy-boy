// Lane 70199, finding 70146-7: a steady-state Home refresh (the client already holds the store's
// newest play minute, as den-home sends it) still runs the 50-row delta read, because the
// boundary test is inclusive (`newest < sinceMinute` returns null, `==` reads on, kept for
// T2.5), yet history_refresh charged the flat HISTORY_REFRESH_EXTRA_ROWS = 5. The refresh now
// charges the rows each of its own reads returned: here the 1-row head check plus the 50-row
// read. Control: a client ahead of the store (held minute past the newest play) runs only the
// head check, so no 50-row read is charged. Real lib code over the throwaway local store
// (tests/setup.ts); the gate and Spotify are stand-ins, after() runs its task at once, and
// freeze mode keeps the harvest off, so the charge is the refresh's own reads alone.
import { describe, expect, it, vi } from "vitest";

vi.mock("next/server", () => ({ after: (fn: () => unknown) => void fn() }));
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
const { setBudgetMode, ledgerAdd } = await import("@/lib/db");
const { ownerStore } = await import("./owner-store");
const { q } = await import("./lane8111-helpers");

const START = "2026-12-01T00:00:00.000Z";
const PLAYS = 100; // one a minute from START, so the newest is minute START + 99
const MIN = (iso: string) => Math.floor(Date.parse(iso) / 60000);
const NEWEST_MINUTE = MIN(START) + PLAYS - 1;
const rec = (i: number) => ({
  trackId: `t${i}`, name: `Song ${i}`, artist: "Artist", uri: `spotify:track:t${i}`, album: null, albumImage: null,
  durationMs: 60_000, playedAt: new Date(Date.parse(START) + i * 60_000).toISOString(), contextType: null, contextUri: null,
});

async function ledger(reader: string): Promise<{ calls: number; rows: number }> {
  const r = await q("SELECT coalesce(sum(calls), 0) AS calls, coalesce(sum(modeled_rows), 0) AS rows FROM usage_ledger WHERE reader = ?", [reader]);
  return { calls: Number(r[0].calls), rows: Number(r[0].rows) };
}

/** A charge is fire-and-forget: wait up to 2 s for the reader's call count to move past `from`,
 *  then answer the rows charged since. */
async function chargedSince(reader: string, from: { calls: number; rows: number }) {
  for (let i = 0; i < 100; i++) {
    const now = await ledger(reader);
    if (now.calls > from.calls) return { calls: now.calls - from.calls, rows: now.rows - from.rows };
    await new Promise((r) => setTimeout(r, 20));
  }
  return { calls: 0, rows: 0 };
}

async function refreshCharge(sinceMinute: number) {
  const from = await ledger("history_refresh");
  const r = await refreshHistoryAction(null, 14, sinceMinute);
  const got = await chargedSince("history_refresh", from);
  return { r, got };
}

describe("70146-7: history_refresh charges the rows its own reads returned", { shuffle: false }, () => {
  it("held minute = the store's newest: the 50-row read runs and is charged (1 head row + 50)", async () => {
    await setBudgetMode("freeze");
    await ledgerAdd("lane70199_open", 0); // the ledger table exists before the first read of it
    expect(await ownerStore().recordPlays(Array.from({ length: PLAYS }, (_, i) => rec(i)))).toBe(PLAYS);
    const { r, got } = await refreshCharge(NEWEST_MINUTE);
    console.log(`steady refresh: newPlays=${r.newPlays?.length ?? "null"} charged=${got.rows} in ${got.calls} call(s)`);
    expect(r.ok).toBe(true);
    // The boundary play came back, so the 50-row read ran (the head check alone returns none).
    expect(r.newPlays?.length).toBe(1);
    expect(got.calls).toBe(1);
    expect(got.rows).toBe(1 + 50);
  });

  it("control: a client ahead of the store runs only the head check, no 50-row read is charged", async () => {
    // Same file, same store: the 100 plays above are there.
    const { r, got } = await refreshCharge(NEWEST_MINUTE + 1);
    console.log(`ahead refresh: newPlays=${r.newPlays?.length ?? "null"} charged=${got.rows} in ${got.calls} call(s)`);
    expect(r.ok).toBe(true);
    expect(r.newPlays).toBeNull();
    expect(got.calls).toBe(1);
    expect(got.rows).toBeLessThan(50);
  });
});
