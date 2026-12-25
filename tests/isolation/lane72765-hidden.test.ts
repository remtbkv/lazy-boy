// Lane 72765 (review of 667de330): a playlist public all along whose scan re-reads fail. Synthetic rows only.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/lib/auth", () => ({ freshStoredAccessToken: async () => null }));
import { acceptFriend, redeemFriendCode, setFriendCode } from "@/lib/app-db";
import { forUserAt } from "@/lib/db";
import { friendDiffUris } from "@/lib/friends/cross";
import { DeadlineError, SpotifyError } from "@/lib/spotify";
import type { Track } from "@/lib/spotify/types";
import { syncLibrary } from "@/lib/sync/library";
import { A, B, nameDb, useUserFiles } from "./user-dbs";

let run = 0;
const DB = (u: string) => `lb-65h-${u}-${run}`;
const b = () => forUserAt(B, DB(B));
const tr = (id: string): Track => ({ id, title: id, artist: "Art", uri: `spotify:track:${id}`, album: "al", albumImage: null });
const [X, Z] = ["x", "z"].map(tr);
const seen = async () => {
  const r = await friendDiffUris(A, B, { kind: "library" }, "onlyTheirs");
  if (!r.ok) throw new Error(r.error);
  return r.uris.map((u) => u.slice("spotify:track:".length));
};
const pass = (min: number) => vi.setSystemTime(Date.now() + min * 60_000);
const calls: string[] = [];
const scan = (list: string, tracks: () => Track[], snapshot: () => string = () => list) =>
  syncLibrary(
    {
      me: async () => ({ id: "me-B" }),
      myPlaylistsAll: async () => [{ id: "own", name: "own", ownerId: "me-B", image: null, trackCount: 1, public: true, collaborative: false, snapshot: list }],
      savedTracksHead: async () => ({ total: 0, topAddedAt: null }),
      savedTracksPage: async () => ({ tracks: [], total: 0, topAddedAt: null, next: null }),
      playlistTracks: async () => (calls.push("tracks"), tracks()),
      playlistSnapshot: async () => (calls.push("confirm"), snapshot()),
    } as unknown as Parameters<typeof syncLibrary>[0],
    b(),
    undefined,
    { meId: "me-B" },
  );
const cut = () => {
  throw new DeadlineError("own");
};

beforeEach(async () => {
  run++;
  vi.useFakeTimers({ toFake: ["Date"] });
  useUserFiles();
  vi.stubEnv("SIGNUPS", "invite");
  vi.stubEnv("FRIENDS_LINKING", "on");
  vi.stubEnv("AUTH_SECRET", "lane-72765-secret-0123456789abcdef");
  for (const u of [A, B]) await nameDb(u, DB(u));
  await forUserAt(A, DB(A)).storePlaylists([], "me-A");
  await setFriendCode(B, "code-b", "Bee", Date.now() + 3_600_000, Date.now());
  await redeemFriendCode(A, "code-b", "Ay", "1234", Date.now());
  expect(await acceptFriend(B, A, "1234", Date.now())).toBe("linked");
  await scan("v1", () => [X]);
  expect(await seen()).toEqual(["x"]);
  pass(30);
  calls.length = 0;
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("public all along, too long to read in one tick", () => {
  it("control: the owner's visit lands before the scan lists v2: served", async () => {
    await b().storePlaylistTracks("own", [X, Z], "v2");
    await scan("v2", cut);
    expect(await seen()).toEqual(["x", "z"]);
  });
  it("F2: the visit lands after a scan listed v2: served once a later list still reports v2", async () => {
    await scan("v2", cut);
    pass(10);
    await b().storePlaylistTracks("own", [X, Z], "v2"); // the page's visit: v2's songs, stored whole
    for (let i = 0; i < 3; i++) {
      pass(30);
      await scan("v2", cut);
    }
    expect(await seen()).toEqual(["x", "z"]);
  });
  it("F2b: the scan read v2 whole but could not confirm it: the next list vouches with no second read", async () => {
    await scan("v2", () => [X, Z], () => {
      throw new SpotifyError(502, "bad gateway");
    });
    pass(30);
    await scan("v2", cut);
    expect(await seen()).toEqual(["x", "z"]);
  });
  it("F4: a 429 on the new snapshot call leaves a cut scan its library_listed_at", async () => {
    await b().storePlaylistTracks("own", [X, Z], "v2");
    const before = await b().getFriendScanAt();
    await scan("v2", cut, () => {
      throw new SpotifyError(429, "slow down");
    }).catch(() => {});
    expect((await b().getFriendScanAt())! > before!).toBe(true);
  });
});
