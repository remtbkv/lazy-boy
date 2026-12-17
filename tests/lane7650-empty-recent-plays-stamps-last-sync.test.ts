// Lane 7650 (7613 Tier 3 note db.ts:860 at f4d18069^): a harvest whose recently-played read succeeds with
// an EMPTY list is still a harvest, so it stamps last_sync and capture health reads healthy.
// Before, recordPlays returned on an empty batch ahead of the stamp, so an account with no
// recent plays (a friend's first days) read "History capture stopped" after 2 h however
// healthy the harvests were. A failed read stamps nothing.
import { describe, expect, it } from "vitest";
import { syncRecentPlays } from "@/lib/sync/history";
import { ownerStore } from "./owner-store";

const store = ownerStore();
type FakeSp = Parameters<typeof syncRecentPlays>[0];

function fakeSp(recentlyPlayed: () => Promise<unknown[]>): FakeSp {
  return {
    recentlyPlayed,
    contextName: async () => {
      throw new Error("no contexts in this test");
    },
  } as unknown as FakeSp;
}

describe("an empty recently-played answer (fake Spotify, real store)", () => {
  it("stamps last_sync, so capture health reads healthy; a failed read leaves the stamp alone", async () => {
    await store.setSpotifyTokens({ accessToken: "a", refreshToken: "r", expiresAt: 0 });
    try {
      // Signed in, never harvested: stale.
      expect(await store.getLastSync()).toBeNull();
      expect((await store.getCaptureHealth()).reason).toBe("stale");

      const before = Date.now();
      const { added } = await syncRecentPlays(fakeSp(async () => []), store);
      expect(added).toBe(0);
      const stamp = await store.getLastSync();
      expect(stamp).not.toBeNull();
      expect(Date.parse(stamp as string)).toBeGreaterThanOrEqual(before);
      expect(await store.getCaptureHealth()).toMatchObject({ ok: true, reason: null });

      // A read that fails (Spotify 5xx, network) is no harvest: the stamp stays where it was.
      await expect(
        syncRecentPlays(
          fakeSp(async () => {
            throw new Error("Spotify 503");
          }),
          store,
        ),
      ).rejects.toThrow("Spotify 503");
      expect(await store.getLastSync()).toBe(stamp);
    } finally {
      await store.clearSpotifyTokens();
    }
  });
});
