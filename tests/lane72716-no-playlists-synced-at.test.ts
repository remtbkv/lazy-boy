// Lane 72716 (friends follow-up 4): storePlaylists wrote `playlists_synced_at` at the start of every
// scan, and nothing has read it since the friends' 6-hour check moved to library.ts's stamps
// (docs/FRIENDS.md §3). The write went; me_id, which the rescan's owned-playlist filter reads, stays.
// Each of the three tiers (unchanged, artwork only, a rewrite) is run on the real store (a throwaway
// file) and read back from the database.
import { beforeEach, describe, expect, it } from "vitest";
import { ownerStore } from "./owner-store";
import { rawClient, resetStore } from "./adversarial/helpers";

const store = ownerStore();
const pl = (id: string, image: string | null = null) => ({ id, name: `List ${id}`, ownerId: "me", image, trackCount: 1, isPublic: true });
const meta = async (key: string) => ((await (await rawClient()).execute({ sql: "SELECT value FROM meta WHERE key = ?", args: [key] })).rows[0]?.value ?? null);

beforeEach(resetStore);

describe("storePlaylists writes no playlists_synced_at (lane 72716)", () => {
  it("on a rewrite, an artwork-only change and an unchanged list; me_id is still written", async () => {
    await store.storePlaylists([pl("p1"), pl("p2")], "me");
    expect(await meta("playlists_synced_at")).toBeNull();
    expect(await meta("me_id")).toBe("me");
    await store.storePlaylists([pl("p1", "https://mosaic.scdn.co/rotated"), pl("p2")], "me-2");
    expect(await meta("playlists_synced_at")).toBeNull();
    expect(await meta("me_id")).toBe("me-2");
    await store.storePlaylists([pl("p1", "https://mosaic.scdn.co/rotated"), pl("p2")], "me-3");
    expect(await meta("playlists_synced_at")).toBeNull();
    expect(await meta("me_id")).toBe("me-3");
  });
});
