// Lane 70178 (hand mutants over history-actions.ts): two answers no existing test held.
//  - dockDataAction marks `mine` on exactly the playlists whose owner is the stored me_id
//    (DockData: "`mine` lets Subtract offer in-place removal only on playlists you own"). The
//    isolation suite reads the dock's playlists, not this flag.
//  - dayTracksAction answers a `day` that is not YYYY-MM-DD with nothing, before any read (an
//    action is a public endpoint; the day comes from the browser).
// Real history-actions and db.ts over the throwaway local store (tests/setup.ts); the gate and the
// Spotify client are stand-ins.
import { describe, expect, it, vi } from "vitest";

vi.mock("next/server", () => ({ after: () => {} }));
vi.mock("next/navigation", () => ({ unstable_rethrow: () => {} }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));
vi.mock("@/lib/auth", () => ({}));
vi.mock("@/lib/require-user", async () => {
  const { ownerUid } = await import("./owner-store");
  return { requireActionUser: async () => ({ uid: ownerUid(), admin: true }) };
});
vi.mock("@/lib/session", () => ({ getSpotify: async () => ({}) }));

const { dockDataAction, dayTracksAction } = await import("@/app/(app)/history-actions");
const { ownerStore } = await import("./owner-store");

const pl = (id: string, ownerId: string | null) => ({ id, name: `List ${id}`, ownerId, image: null, trackCount: 1 });

describe("70178: the dock's ownership flag and the day guard", () => {
  it("mine is true on the user's own playlists and false on followed ones", async () => {
    await ownerStore().storePlaylists([pl("p1", "me"), pl("p2", "someone"), pl("p3", "me")], "me");
    const d = await dockDataAction();
    expect(d.playlists.map((p) => [p.id, p.mine])).toEqual([
      ["p1", true],
      ["p2", false],
      ["p3", true],
    ]);
  });

  it("a day that is not YYYY-MM-DD answers nothing instead of failing", async () => {
    await expect(dayTracksAction("not-a-day")).resolves.toEqual([]);
    await expect(dayTracksAction("2026-12-01' OR 1=1 --")).resolves.toEqual([]);
  });
});
