// docs/FRIENDS.md §10: FRIENDS_LINKING. Off unless exactly "on": the server refuses making,
// entering and accepting a code, and every cross-user read (linkedFriend answers null) even for a
// pair already linked; the page shows one line in place of the link controls. On: all of it works.
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const gate = vi.hoisted(() => ({ uid: "" }));
vi.mock("@/lib/require-user", () => ({ requireActionUser: async () => ({ uid: gate.uid }) }));
vi.mock("next/cache", async (orig) => ({ ...(await orig<typeof import("next/cache")>()), revalidatePath: () => {} }));

import { acceptFriend, linkedFriend, linkedFriends, redeemFriendCode, setFriendCode } from "@/lib/app-db";
import { forUserAt } from "@/lib/db";
import { compareWithFriend, NOT_LINKED } from "@/lib/friends/cross";
import { friendsLinkingOn } from "@/lib/identity";
import { answerFriendAction, compareLibrariesAction, createFriendCodeAction, linkedFriendsAction, redeemFriendCodeAction } from "@/app/(app)/friends/actions";
import { A, B, nameDb, useUserFiles } from "./user-dbs";

const SOON = { ok: false, error: "Linking with friends opens soon." };
const NOW = Date.now();
const DB = (u: string) => `lb-u-${u}`;

beforeEach(async () => {
  useUserFiles();
  vi.stubEnv("SIGNUPS", "invite");
  vi.stubEnv("AUTH_SECRET", "friends-switch-test-secret-0123456789");
  for (const u of [A, B]) await nameDb(u, DB(u));
  const b = forUserAt(B, DB(B));
  await b.storePlaylists([{ id: "B-own", name: "mix", ownerId: "me-B", image: null, trackCount: 1, isPublic: true, collaborative: false }], "me-B");
  await b.storePlaylistTracks("B-own", [{ id: "t1", title: "T", artist: "X", uri: "spotify:track:t1", album: "al", albumImage: null }]);
  await b.setLibrarySyncedAt(); // a scan that reached the end (the 6-hour bound, FRIENDS.md §3)
  await forUserAt(A, DB(A)).storeSavedTracks([]);
  gate.uid = A;
});
afterEach(() => {
  vi.unstubAllEnvs();
});

/** A linked pair, made with the switch on (as one made before the switch went off). */
async function linkAB(): Promise<void> {
  vi.stubEnv("FRIENDS_LINKING", "on");
  await setFriendCode(B, "code-b", "Bee", NOW + 3_600_000, NOW);
  expect(await redeemFriendCode(A, "code-b", "Ay", "4071", NOW)).toMatchObject({ ok: true });
  expect(await acceptFriend(B, A, "4071", NOW)).toBe("linked");
}

describe("FRIENDS_LINKING", () => {
  it.each([undefined, "", "off", "ON", "true", "1", " on"])("is off for %j", (v) => {
    if (v === undefined) vi.stubEnv("FRIENDS_LINKING", undefined as unknown as string);
    else vi.stubEnv("FRIENDS_LINKING", v);
    expect(friendsLinkingOn()).toBe(false);
  });

  it("off: making, entering and accepting a code are refused on the server", async () => {
    vi.stubEnv("FRIENDS_LINKING", "off");
    expect(await createFriendCodeAction("Ay")).toEqual(SOON);
    expect(await redeemFriendCodeAction("0123456789", "Ay")).toEqual(SOON);
    expect(await answerFriendAction(B, "4071")).toEqual(SOON);
  });

  it("off: a pair already linked reads nothing of each other", async () => {
    await linkAB();
    vi.stubEnv("FRIENDS_LINKING", "off");
    expect(await linkedFriend(A, B)).toBeNull();
    expect(await linkedFriends(A)).toEqual([]);
    expect(await compareWithFriend(A, B, { kind: "library" })).toEqual({ ok: false, error: NOT_LINKED });
    expect(await compareLibrariesAction(B)).toEqual({ ok: false, error: NOT_LINKED });
    expect(await linkedFriendsAction()).toEqual({ ok: true, friends: [] });
  });

  it("on: a code is made, and a linked pair compares", async () => {
    vi.stubEnv("FRIENDS_LINKING", "on");
    expect(await createFriendCodeAction("Ay")).toMatchObject({ ok: true, code: expect.any(String) });
    await linkAB();
    expect(await linkedFriend(A, B)).toMatchObject({ uid: B });
    expect(await compareLibrariesAction(B)).toMatchObject({ ok: true });
  });

  it("the page passes the switch and shows one line in place of the link controls when off", () => {
    const page = readFileSync("src/app/(app)/friends/page.tsx", "utf8");
    expect(page).toContain("linking={friendsLinkingOn()}");
    const client = readFileSync("src/app/(app)/friends/friends-client.tsx", "utf8");
    expect(client).toContain("{on && linking ? <LinkForms");
    expect(client).toContain("{on && !linking ? <p className={`mt-10 max-w-2xl ${MUTED}`}>Linking with friends opens soon.</p> : null}");
  });
});
