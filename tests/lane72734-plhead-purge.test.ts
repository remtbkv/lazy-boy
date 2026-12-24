// Lane 72734, item 5 (final review of lanes 72721/72728). The playlist page keeps the header of a
// playlist with no stored row in meta `plhead:<id>` (db.ts storePlaylistHeader). storePlaylists'
// rewrite drops a playlist's cached tracks and its plsnap and pltracks_at markers once the playlist
// is in no list, but kept every plhead row for good: one meta row per playlist ever opened by URL.
// It now drops plhead the same way.
//
// Control: the header of a playlist still in the list is kept.
// Real store (throwaway file).
import { beforeEach, describe, expect, it } from "vitest";
import { rawClient, resetStore } from "./adversarial/helpers";
import { ownerStore } from "./owner-store";

const store = ownerStore();
const pl = (id: string) => ({ id, name: `List ${id}`, ownerId: "me", image: null, trackCount: 1 });
const head = (name: string) => ({ name, ownerId: "them", image: null, trackCount: 3 });

describe("72734-5: plhead rows go with the playlist", () => {
  beforeEach(resetStore);

  it("a list rewrite drops the header of a playlist in no list, and keeps one in it", async () => {
    await store.storePlaylists([pl("a")], "me");
    await store.storePlaylistHeader("byurl", head("Opened by URL"));
    await store.storePlaylistHeader("a", head("In the list"));
    expect(await store.getPlaylistHeader("byurl")).not.toBeNull();

    await store.storePlaylists([pl("a"), pl("b")], "me"); // the list moved: the rewrite tier

    const keys = (await (await rawClient()).execute("SELECT key FROM meta WHERE key LIKE 'plhead:%' ORDER BY key")).rows.map(
      (r) => String(r.key),
    );
    expect(keys).toEqual(["plhead:a"]);
    expect(await store.getPlaylistHeader("byurl")).toBeNull();
  });
});
