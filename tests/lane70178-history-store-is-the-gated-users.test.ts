// Lane 70178 (hand mutants over history-actions.ts): each action opens the store of the uid its
// gate answered (`forUser(user.uid)`), never a fixed one. In Phase 1 the gate admits only
// OWNER_UID, so no real caller tells `forUser(user.uid)` from `forUser(OWNER_UID)`; this test
// admits a second uid at the gate (as Phase 2's will) and holds that the action then fails on
// that uid's missing database (forUser: "no database is mapped to user") instead of answering
// Rem's rows. Real history-actions and db.ts over the throwaway local store holding Rem's plays;
// the gate is a stand-in.
import { describe, expect, it, vi } from "vitest";

vi.mock("next/server", () => ({ after: () => {} }));
vi.mock("next/navigation", () => ({ unstable_rethrow: () => {} }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));
vi.mock("@/lib/auth", () => ({}));
vi.mock("@/lib/require-user", async () => {
  const { mintUid } = await import("@/lib/identity");
  return { requireActionUser: async () => ({ uid: mintUid("friendfriend"), admin: false }) };
});
vi.mock("@/lib/session", () => ({
  getSpotify: async () => ({ recentlyPlayed: async () => [], contextName: async () => null }),
}));

const { dayTracksAction, allTimePlaysAction, refreshHistoryAction } = await import("@/app/(app)/history-actions");
const { setBudgetMode } = await import("@/lib/db");
const { ownerStore } = await import("./owner-store");

describe("70178: the history actions read the gated uid's store", () => {
  it("a second uid past the gate never gets Rem's rows", async () => {
    await setBudgetMode("freeze");
    expect(
      await ownerStore().recordPlays([
        {
          trackId: "rem1", name: "Rem only", artist: "Artist", uri: "spotify:track:rem1", album: null, albumImage: null,
          durationMs: 60_000, playedAt: "2026-12-01T12:00:00.000Z", contextType: null, contextUri: null,
        },
      ]),
    ).toBe(1);
    await expect(dayTracksAction("2026-12-01")).rejects.toThrow(/no database is mapped/);
    await expect(allTimePlaysAction()).rejects.toThrow(/no database is mapped/);
    await expect(refreshHistoryAction("all", 14, null)).rejects.toThrow(/no database is mapped/);
  });
});
