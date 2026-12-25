// Lane 72761 (review of 72751): the plsnap deletion in storePlaylists, on a playlist that was public
// throughout. Synthetic rows only.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/lib/auth", () => ({ freshStoredAccessToken: async () => null }));
import { acceptFriend, redeemFriendCode, setFriendCode } from "@/lib/app-db";
import { forUserAt } from "@/lib/db";
import { compareWithFriend } from "@/lib/friends/cross";
import { DeadlineError, SpotifyError } from "@/lib/spotify";
import { syncLibrary } from "@/lib/sync/library";
import type { Track } from "@/lib/spotify/types";
import { A, B, nameDb, useUserFiles } from "./user-dbs";

let run = 0;
const DB = (u: string) => `lb-r-${u}-${run}`;
const tr = (id: string, title: string): Track => ({ id, title, artist: "Art", uri: `spotify:track:${id}`, album: "al", albumImage: null });
const X = tr("x", "X");
const Z = tr("z", "Z");
const b = () => forUserAt(B, DB(B));
const library = async () => {
  const r = await compareWithFriend(A, B, { kind: "library" });
  if (!r.ok) throw new Error(r.error);
  return r.onlyTheirs.songs.map((s) => s.title);
};
const calls: string[] = [];
const scan = (snapshot: string, tracks: () => Track[]) =>
  syncLibrary(
    {
      me: async () => ({ id: "me-B" }),
      myPlaylistsAll: async () => [{ id: "own", name: "own", ownerId: "me-B", image: null, trackCount: 1, public: true, collaborative: false, snapshot }],
      savedTracksHead: async () => ({ total: 0, topAddedAt: null }),
      savedTracksPage: async () => ({ tracks: [], total: 0, topAddedAt: null, next: null }),
      playlistTracks: async () => (calls.push("tracks"), tracks()),
      playlistSnapshot: async () => (calls.push("confirm"), snapshot),
    } as unknown as Parameters<typeof syncLibrary>[0],
    b(),
    undefined,
    { meId: "me-B" },
  );
const pass = (min: number) => vi.setSystemTime(Date.now() + min * 60_000);

beforeEach(async () => {
  run++;
  calls.length = 0;
  vi.useFakeTimers({ toFake: ["Date"] });
  useUserFiles();
  vi.stubEnv("SIGNUPS", "invite");
  vi.stubEnv("FRIENDS_LINKING", "on");
  vi.stubEnv("AUTH_SECRET", "lane-72761-secret-0123456789abcdef");
  for (const u of [A, B]) await nameDb(u, DB(u));
  await forUserAt(A, DB(A)).storePlaylists([], "me-A");
  await setFriendCode(B, "code-b", "Bee", Date.now() + 3_600_000, Date.now());
  await redeemFriendCode(A, "code-b", "Ay", "1234", Date.now());
  expect(await acceptFriend(B, A, "1234", Date.now())).toBe("linked");
  await scan("v1", () => [X]);
  expect(await library()).toEqual(["X"]);
  calls.length = 0;
  pass(30);
  // The owner adds Z to the always-public playlist and opens its page: Spotify's v2 songs, stored whole.
  await b().storePlaylistTracks("own", [X, Z], "v2");
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("a playlist public all along, its page opened in the minute before a scan lists it", () => {
  it("control: the scan re-reads it and it is served, for one tracks read and one confirm", async () => {
    expect(await scan("v2", () => [X, Z])).toBe(true);
    expect(await library()).toEqual(["X", "Z"]);
    expect(calls).toEqual(["tracks", "confirm"]);
  });
  it("control: opened over a minute before, it is served with no read", async () => {
    pass(2);
    expect(await scan("v2", () => [X, Z])).toBe(true);
    expect(await library()).toEqual(["X", "Z"]);
    expect(calls).toEqual([]);
  });
  it("Spotify fails the scan's re-read once: still served", async () => {
    await scan("v2", () => { throw new SpotifyError(502, "bad gateway"); });
    expect(await library()).toEqual(["X", "Z"]);
  });
  it("a playlist too long for one tick: served after three later scans and visits", async () => {
    const cut = () => { throw new DeadlineError("own"); };
    await scan("v2", cut);
    for (let i = 0; i < 3; i++) {
      pass(15);
      await b().storePlaylistTracks("own", [X, Z], "v2"); // the owner opens the page again
      pass(15);
      await scan("v2", cut);
    }
    expect(await library()).toEqual(["X", "Z"]);
  });
});
