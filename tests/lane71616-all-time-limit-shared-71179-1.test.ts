// Lane 71616, finding 71179-1 (decided by lane 71590, DECIDED.md Q108 option c): the two
// getAllTimePlays calls in history-actions.ts (allTimePlaysAction, and refreshHistoryAction's
// "all" answer) pass memory-rows.ts's ALL_TIME_LIMIT, the cap its doc names, so Home's derived
// All time list (buildAllTime) and the server's hold the same number of songs by one constant.
// Known answer: with ALL_TIME_LIMIT mocked to 7, both calls ask the store for 7. With a literal
// 300 at either call that call asks for 300.
// Real history-actions and db.ts over the throwaway local store (tests/setup.ts); the gate, the
// tz cookie and the Spotify client are stand-ins, freeze mode keeps the harvest off, and forUser
// hands back the real store with getAllTimePlays recording its limit.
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
vi.mock("@/app/(app)/home/memory-rows", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/app/(app)/home/memory-rows")>()),
  ALL_TIME_LIMIT: 7,
}));
const limits: number[] = [];
vi.mock("@/lib/db", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/db")>();
  return {
    ...real,
    forUser: (uid: Parameters<typeof real.forUser>[0]) => {
      // The store's methods are frozen closures over the user, so the spy is an own property of
      // an object that inherits the rest from the real store.
      const store = real.forUser(uid);
      return Object.create(store, {
        getAllTimePlays: {
          value: (limit: number) => {
            limits.push(limit);
            return store.getAllTimePlays(limit);
          },
        },
      });
    },
  };
});

const { refreshHistoryAction, allTimePlaysAction } = await import("@/app/(app)/history-actions");
const { setBudgetMode } = await import("@/lib/db");

describe("71179-1: history-actions passes ALL_TIME_LIMIT to getAllTimePlays", { shuffle: false }, () => {
  it("allTimePlaysAction asks for ALL_TIME_LIMIT songs", async () => {
    limits.length = 0;
    await allTimePlaysAction();
    expect(limits).toEqual([7]);
  });

  it("refreshHistoryAction('all') asks for ALL_TIME_LIMIT songs", async () => {
    await setBudgetMode("freeze");
    limits.length = 0;
    const r = await refreshHistoryAction("all", 14, null);
    expect(r.day).toBe("all");
    expect(limits).toEqual([7]);
  });
});
