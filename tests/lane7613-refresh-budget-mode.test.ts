// Lane 7613 (logic audit of changes since 2026-08-20), finding F1: Home's refreshHistoryAction
// reads no budget mode. /api/sync stops harvesting in freeze (SYNC_ON_LOAD,
// src/lib/budget/modes.ts: "the cron tick still captures"), and CAPACITY §6 says freeze keeps
// capture and drops everything optional, but Home calls this action on every song change, twice
// (den-home.tsx forces it past the interval), and each call harvests recently-played. Real lib
// code over the throwaway local store; only the gate and the Spotify client are stand-ins.
import { describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ recentCalls: 0 }));

vi.mock("next/server", () => ({ after: () => {} }));
vi.mock("next/navigation", () => ({ unstable_rethrow: () => {} }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));
vi.mock("@/lib/auth", () => ({}));
vi.mock("@/lib/require-user", async () => {
  const { ownerUid } = await import("./owner-store");
  return { requireActionUser: async () => ({ uid: ownerUid(), admin: true }) };
});
vi.mock("@/lib/session", () => ({
  getSpotify: async () => ({
    recentlyPlayed: async () => {
      state.recentCalls++;
      return [];
    },
    contextName: async () => null,
  }),
}));

const { refreshHistoryAction } = await import("@/app/(app)/history-actions");
const { setBudgetMode } = await import("@/lib/db");

describe("Home's history refresh follows the budget mode", () => {
  // Lane 71710: production's refresh makes no recently-played call in any mode (the cron's step
  // captures, PLAN §7.6), so the normal-mode control answers ok with none.
  it("normal mode: the refresh answers ok and makes no recently-played call", async () => {
    await setBudgetMode("normal");
    state.recentCalls = 0;
    const r = await refreshHistoryAction("latest", 14, null);
    expect(r.ok).toBe(true);
    expect(state.recentCalls).toBe(0);
  });

  it("freeze: the refresh makes no recently-played call (only the cron tick captures)", async () => {
    await setBudgetMode("freeze");
    state.recentCalls = 0;
    await refreshHistoryAction("latest", 14, null);
    expect(state.recentCalls).toBe(0);
  });
});
