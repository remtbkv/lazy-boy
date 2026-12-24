// Lane 72761 probes, on the harness of lane 72751: a friend's read checks a playlist and reads its songs in one statement, and a stored list
// vouches for no songs read after its own read began. docs/FRIENDS.md §3, §4.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Runs `hook` once, right after the first read that looks at a `plsnap:` row: a store by another
// writer landing between the check of a playlist and whatever is read next.
const race = vi.hoisted(() => ({ hook: null as null | (() => Promise<void>), ran: 0, sent: null as null | string[] }));
vi.mock("@libsql/client", async (orig) => {
  const real = await orig<typeof import("@libsql/client")>();
  const text = (s: unknown) => (typeof s === "string" ? s : (s as { sql: string }).sql);
  const after = async (sqls: string[]) => {
    race.sent?.push(...sqls);
    if (!race.hook || !sqls.some((q) => /^\s*SELECT\b/.test(q) && q.includes("plsnap:"))) return;
    const h = race.hook;
    race.hook = null;
    race.ran++;
    await h();
  };
  return {
    ...real,
    createClient: (cfg: Parameters<typeof real.createClient>[0]) => {
      const c = real.createClient(cfg);
      const execute = c.execute.bind(c) as (s: unknown) => Promise<unknown>;
      const batch = c.batch.bind(c) as (s: unknown[], m?: unknown) => Promise<unknown>;
      Object.assign(c, {
        execute: async (s: unknown) => {
          const out = await execute(s);
          await after([text(s)]);
          return out;
        },
        batch: async (ss: unknown[], mode?: unknown) => {
          const out = await batch(ss, mode);
          await after(ss.map(text));
          return out;
        },
      });
      return c;
    },
  };
});
vi.mock("@/lib/auth", () => ({ freshStoredAccessToken: async () => null }));

import { acceptFriend, redeemFriendCode, setFriendCode } from "@/lib/app-db";
import { forUserAt } from "@/lib/db";
import { compareWithFriend, playlistHandle } from "@/lib/friends/cross";
import type { Track } from "@/lib/spotify/types";
import { A, B, nameDb, useUserFiles } from "./user-dbs";

const NOW = Date.now();
let run = 0;
const DB = (u: string) => `lb-u-${u}-${run}`;
const tr = (id: string, title: string): Track => ({ id, title, artist: "Art", uri: `spotify:track:${id}`, album: "al", albumImage: null });
const X = tr("x", "X");
const Y = tr("y", "Y");
const Z = tr("z", "Z");
const SECRET = tr("sec", "PRIVATE-ERA");
const CONFIRMED = { confirmed: true };
const b = () => forUserAt(B, DB(B));
const row = (id: string, snapshot: string, isPublic: boolean | null = true, over: { name?: string; image?: string } = {}) => ({
  id, snapshot, name: id, ownerId: "me-B", image: null as string | null, trackCount: 1, isPublic, collaborative: false, ...over,
});
const library = async () => {
  const r = await compareWithFriend(A, B, { kind: "library" });
  if (!r.ok) throw new Error(r.error);
  return r.onlyTheirs.songs.map((s) => s.title);
};
const onePlaylist = (id: string) => compareWithFriend(A, B, { kind: "playlists", mine: "pa", theirs: playlistHandle(A, B, id)! });

beforeEach(async () => {
  run++;
  useUserFiles();
  Object.assign(race, { hook: null, ran: 0, sent: null });
  vi.stubEnv("SIGNUPS", "invite");
  vi.stubEnv("FRIENDS_LINKING", "on");
  vi.stubEnv("AUTH_SECRET", "lane-72761-secret-0123456789abcdef");
  for (const u of [A, B]) await nameDb(u, DB(u));
  const a = forUserAt(A, DB(A));
  await a.storePlaylists([{ ...row("pa", "pa-1", false), ownerId: "me-A" }], "me-A");
  await a.storePlaylistTracks("pa", [Y], "pa-1");
  await setFriendCode(B, "code-b", "Bee", NOW + 3_600_000, NOW);
  expect(await redeemFriendCode(A, "code-b", "Ay", "1234", NOW)).toMatchObject({ ok: true });
  expect(await acceptFriend(B, A, "1234", NOW)).toBe("linked");
  await b().setLibrarySyncedAt();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});


const L = (snapshot: string, over = {}) => ({ ...row("own", snapshot), ...over });
describe("the recheck does not refuse a playlist whose songs did not change", () => {
  const at = () => ({ listedAt: new Date().toISOString() });
  beforeEach(async () => {
    await b().storePlaylists([row("other", "o1"), L("v2")], "me-B", at());
    await b().storePlaylistTracks("other", [Z], "o1", CONFIRMED);
    await b().storePlaylistTracks("own", [X], "v2", CONFIRMED);
  });
  const same: [string, () => Promise<unknown>][] = [
    ["a visit storing the same songs", () => b().storePlaylistTracks("own", [X], "v2")],
    ["a clean storing the same songs with no snapshot", () => b().storePlaylistTracks("own", [X])],
    ["a scan storing the same list", () => b().storePlaylists([row("other", "o1"), L("v2")], "me-B", at())],
    ["a scan storing new artwork", () => b().storePlaylists([row("other", "o1"), L("v2", { image: "https://i.scdn.co/n" })], "me-B", at())],
    ["a scan storing a rename and a new order", () => b().storePlaylists([L("v2", { name: "new" }), row("other", "o1")], "me-B", at())],
  ];
  it.each(same)("%s", async (_, store) => {
    race.hook = async () => void (await store());
    expect(await onePlaylist("own")).toMatchObject({ ok: true, onlyTheirs: { songs: [{ title: "X" }] } });
    expect(race.ran).toBe(1);
    expect(await library()).toContain("X");
  });
});
describe("private-era songs stored around a list read at v2 are not served", () => {
  it.each([[-59, false], [0, false], [30, false]])("tracks stored %i s from the list read's start", async (s) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t0 = Date.now();
    vi.setSystemTime(t0 + s * 1000);
    await b().storePlaylistTracks("own", [X, SECRET], "v2");
    await b().storePlaylists([L("v2")], "me-B", { listedAt: new Date(t0).toISOString() });
    expect(await library()).toEqual([]);
    // Made private, then listed public again at the same snapshot, a second scan's list: still nothing.
    await b().storePlaylists([L("v2", { isPublic: false })], "me-B", { listedAt: new Date(t0).toISOString() });
    await b().storePlaylists([L("v2")], "me-B", { listedAt: new Date(t0).toISOString() });
    expect(await library()).toEqual([]);
  });
  it("A's own compare never opens or changes B's store beyond reads, nor serves A's songs as B's", async () => {
    await b().storePlaylists([L("v2")], "me-B", { listedAt: new Date().toISOString() });
    await b().storePlaylistTracks("own", [X], "v2", CONFIRMED);
    const a = forUserAt(A, DB(A));
    expect(await a.getFriendVisibleTracks()).toEqual([]);
    expect(await a.getFriendVisiblePlaylistTracks("own")).toBeNull();
    expect(await b().getFriendVisiblePlaylistTracks("pa")).toBeNull();
  });
});
