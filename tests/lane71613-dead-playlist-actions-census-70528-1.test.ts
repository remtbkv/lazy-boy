// Lane 71613, finding 70528-1 (decided by lane 71590, DECIDED.md Q77 option a). playPlaylistAction and
// deletePlaylistAction had no caller under src since b96a2ffb removed the playlist grid's context menu,
// yet each stayed an exported server action, so a client could still post to it. Both are deleted, and
// with them the code only deletePlaylistAction reached: Service.deletePlaylist,
// Resources.unfollowPlaylist and the store's deletePlaylistFromDb.
//
// Known answer: the server actions src/app/(app)/actions.ts exports, read from the source the way
// tests/isolation/authz-doc.ts's census reads them (`export async function <name>`), are exactly the
// list below, and the three service/store methods are gone. A new action means a new row here, as it
// means a new entry in tests/isolation/authz-registry.ts.
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { Service } from "@/lib/spotify/service";
import { Resources } from "@/lib/spotify/resources";
import { ownerStore } from "./owner-store";

const ACTIONS_TS = path.resolve(__dirname, "../src/app/(app)/actions.ts");

const EXPECTED = [
  "login",
  "reauthForDisconnect", // production's Disconnect (lane 71710)
  "logout",
  "disconnectAction", // production's Disconnect (lane 71710)
  "mergeAction",
  "startCleanAction",
  "saveQueueAction",
  "subtractPreviewAction",
  "saveCompareDiffAction",
  "addToQueueAction",
  "playTrackAction",
  "playFromPlaylistAction",
  "trackMenuAction",
  "saveToLikedAction",
  "removeFromPlaylistAction",
  "playerSetPlayingAction",
  "playPlaylistTrackAction",
  "resumePlaylistAction",
];

const exported = (): string[] =>
  [...readFileSync(ACTIONS_TS, "utf8").matchAll(/^export async function (\w+)/gm)].map((m) => m[1]);

describe("70528-1: actions.ts exports no dead playlist action", () => {
  it("exports exactly the server actions the app uses", () => {
    expect(exported()).toEqual(EXPECTED);
  });

  it("neither playPlaylistAction nor deletePlaylistAction is exported", () => {
    expect(exported().filter((n) => n === "playPlaylistAction" || n === "deletePlaylistAction")).toEqual([]);
  });

  it("the delete chain under the action is gone: Service.deletePlaylist, Resources.unfollowPlaylist, deletePlaylistFromDb", () => {
    expect("deletePlaylist" in Service.prototype).toBe(false);
    // Land 71758: Resources.unfollowPlaylist is back as Service.createFilled's cleanup of a playlist whose fill
    // failed (lane 71790, finding 71785-4); no action reaches it.
    expect("unfollowPlaylist" in Resources.prototype).toBe(true);
    expect("deletePlaylistFromDb" in ownerStore()).toBe(false);
  });
});
