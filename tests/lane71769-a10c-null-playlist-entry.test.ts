// Lane 71769, finding 71740 A10 (third bullet): normPlaylist read `raw.id` and `raw.owner.id`
// unguarded (resources.ts), so one null entry in `/me/playlists`, or one without an owner, threw a
// TypeError out of every library scan for that user. Whether Spotify sends such an entry is not
// known (71740 says so); the scan now leaves it out and keeps the rest. The real Spotify client
// against a scripted fetch, the owner's store.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { syncLibrary } from "@/lib/sync/library";
import { ownerStore, ownerUid } from "./owner-store";
import { resetStore } from "./adversarial/helpers";

const rawPlaylist = (id: string) => ({
  id,
  name: `list ${id}`,
  description: null,
  owner: { id: "rem-spotify", display_name: "Rem" },
  items: { total: 0 },
  images: [],
  public: false,
  collaborative: false,
  snapshot_id: `snap-${id}`,
});

function scripted(items: unknown[]) {
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.pathname === "/v1/me/playlists") return Response.json({ items, next: null, total: items.length });
    if (url.pathname === "/v1/me/tracks") return Response.json({ items: [], next: null, total: 0 });
    if (url.pathname.startsWith("/v1/playlists/") && url.pathname.endsWith("/items")) {
      return Response.json({ items: [], next: null, total: 0 });
    }
    throw new Error(`unexpected ${url.pathname}`);
  });
}

beforeEach(resetStore);
afterEach(() => vi.unstubAllGlobals());

describe("a malformed /me/playlists entry (71740 A10)", () => {
  it("a null entry and an entry without an owner are left out; the other playlists list", async () => {
    scripted([rawPlaylist("a"), null, { ...rawPlaylist("b"), owner: null }, { ...rawPlaylist("c"), id: null }, rawPlaylist("d")]);
    const { spotifyClient } = await import("@/lib/spotify");
    const sp = spotifyClient(ownerUid(), { uid: ownerUid(), accessToken: "tok" }, true, "test");
    const lists = await sp.myPlaylistsAll();
    expect(lists.map((p) => p.id)).toEqual(["a", "d"]);
  });

  it("the library scan stores the well-formed playlists and completes, where it threw before", async () => {
    scripted([rawPlaylist("a"), null, rawPlaylist("d")]);
    const { spotifyClient } = await import("@/lib/spotify");
    const sp = spotifyClient(ownerUid(), { uid: ownerUid(), accessToken: "tok" }, true, "test");
    await syncLibrary(sp, ownerStore(), undefined, { meId: "rem-spotify" });
    expect([...(await ownerStore().getPlaylistSnapshots()).keys()].sort()).toEqual(["a", "d"]);
    expect(await ownerStore().getLibrarySyncedAt()).not.toBeNull();
  });
});
