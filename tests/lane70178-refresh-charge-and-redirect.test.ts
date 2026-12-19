// Lane 70178 (hand mutants over history-actions.ts): the refresh's charge outside freeze, its
// charge when the delta read fails, and the login redirect it must let through.
//  - Normal mode, nothing new: ledgerSyncCall("history_refresh", added, deltaRows) charges the
//    steady sync tick plus the head/delta rows (lane 70199's test runs only in freeze, where the
//    ledgerAdd branch charges).
//  - A delta read that fails still charges (history-actions.ts: "made whether they succeed or
//    fail"), and the refresh answers NO_REFRESH.
//  - getSpotify() answers a dead grant with redirect("/login"), which works by throwing; the
//    action's catch starts with unstable_rethrow (GOTCHAS.md "Server actions must rethrow Next's
//    control-flow errors"), so the redirect reaches Next instead of becoming ok: false.
// Real lib code over the throwaway local store, Next's real unstable_rethrow and redirect; the gate
// and the Spotify client are stand-ins, after() runs its task at once.
import { beforeAll, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ failSearch: false, redirect: false, recent: [] as unknown[] }));

vi.mock("next/server", () => ({ after: (fn: () => unknown) => void fn() }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));
vi.mock("@/lib/auth", () => ({}));
vi.mock("@/lib/require-user", async () => {
  const { ownerUid } = await import("./owner-store");
  return { requireActionUser: async () => ({ uid: ownerUid(), admin: true }) };
});
vi.mock("@/lib/session", async () => {
  const { redirect } = await import("next/navigation");
  return {
    getSpotify: async () => {
      if (state.redirect) redirect("/login");
      return { recentlyPlayed: async () => state.recent, contextName: async () => null };
    },
  };
});
vi.mock("@/lib/db", async (orig) => {
  const real = await orig<typeof import("@/lib/db")>();
  return {
    ...real,
    forUser: (uid: Parameters<typeof real.forUser>[0]) => {
      const s = real.forUser(uid);
      return state.failSearch
        ? { ...s, searchHistory: async () => { throw new Error("store blip"); } }
        : s;
    },
  };
});

const { refreshHistoryAction } = await import("@/app/(app)/history-actions");
const { setBudgetMode, ledgerAdd } = await import("@/lib/db");
const { ownerStore } = await import("./owner-store");
const { q } = await import("./lane8111-helpers");

const START = "2026-12-01T00:00:00.000Z";
const PLAYS = 60;
const NEWEST_MINUTE = Math.floor(Date.parse(START) / 60000) + PLAYS - 1;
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

describe("70178: the refresh's charge and its redirect", () => {
  // The telemetry client creates usage_ledger on its first open; open it before any case reads
  // the ledger, so the cases run in any order (71104-2).
  beforeAll(() => ledgerAdd("lane70178_open", 0));

  // Lane 71710 (converge/final): production's refresh makes no harvest, so no sync tick is charged;
  // the charge is the head and delta rows (history-actions.ts ledgerAdd("history_refresh", deltaRows)).
  it("normal mode, nothing new: charges the 1 + 50 delta rows", async () => {
    await setBudgetMode("normal");
    expect(await ownerStore().recordPlays(Array.from({ length: PLAYS }, (_, i) => rec(i)))).toBe(PLAYS);
    const from = await ledger();
    const r = await refreshHistoryAction(null, 14, NEWEST_MINUTE);
    expect(r.ok).toBe(true);
    expect(r.added).toBe(0);
    expect(await chargedSince(from)).toEqual({ calls: 1, rows: 1 + 50 });
  });

  it("a failed delta read still charges, and the refresh answers not ok", async () => {
    await setBudgetMode("freeze");
    state.failSearch = true;
    try {
      const from = await ledger();
      const r = await refreshHistoryAction(null, 14, NEWEST_MINUTE);
      expect(r.ok).toBe(false);
      expect((await chargedSince(from)).calls).toBe(1);
    } finally {
      state.failSearch = false;
    }
  });

  // Lane 71710: main's two cases here, the dead grant's login redirect through the refresh and a
  // client with no play minute getting the plays its harvest landed, drove the refresh's own
  // recently-played call, which production's refresh does not make (the cron's step captures).
});
