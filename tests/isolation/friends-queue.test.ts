// docs/FRIENDS.md §6: queue a song for a linked friend. The immediate try (friend's stored token,
// never refreshed), the held song delivered by the receiver's own step, Premium refused with its
// sentence, DND, a revoked link or a disabled receiver while held, a timeout never repeated, the
// limits and the sweeps. Synthetic users A (sender) and B (receiver); Spotify is a scripted fetch.
import { createClient } from "@libsql/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const tokens = vi.hoisted(() => ({ map: {} as Record<string, string | null>, reads: [] as string[] }));
vi.mock("@/lib/auth", () => ({
  freshStoredAccessToken: async (uid: string) => {
    tokens.reads.push(uid);
    const t = tokens.map[uid];
    return t ? { uid, accessToken: t } : null;
  },
}));

import {
  acceptFriend,
  FRIEND_SEND_LIMITS,
  FRIENDS_LINKING_FRESH_MS,
  friendSweeps,
  readFriendsView,
  redeemFriendCode,
  removeFriend,
  setDoNotDisturb,
  setFriendCode,
  stampFriendsLinking,
} from "@/lib/app-db";
import { forUserAt } from "@/lib/db";
import { premiumSentence, queueForFriend } from "@/lib/friends/cross";
import { deliverHeld } from "@/lib/friends/deliver";
import { mintUid, type Uid } from "@/lib/identity";
import { spotifyClient } from "@/lib/spotify";
import type { Track } from "@/lib/spotify/types";
import { A, B, nameDb, useUserFiles } from "./user-dbs";

const C: Uid = mintUid("cccccccccccc");
const NOW = Date.now();
const DB = (u: Uid) => `lb-u-${u}`;
const tr = (id: string, title: string): Track => ({ id, title, artist: "Art", uri: `spotify:track:${id}`, album: "al", albumImage: null });
const SONGS = Array.from({ length: 40 }, (_, i) => tr(`q${i}`, `Song ${i}`));
const song = (i: number) => ({ uri: SONGS[i].uri, title: SONGS[i].title, artist: "Art" });

// Spotify: answers /me/player/queue per bearer with the next scripted status.
type Answer = number | "hang";
let script: Record<string, Answer[]> = {};
let queued: { bearer: string; uri: string }[] = [];
const fetchFake = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  const bearer = (new Headers(init?.headers).get("authorization") ?? "").replace(/^Bearer /, "");
  if (url.pathname !== "/v1/me/player/queue") return new Response("not scripted", { status: 404 });
  const a = (script[bearer] ?? [204]).shift() ?? 204;
  if (a === "hang") throw new TypeError("fetch failed");
  if (a === 204) queued.push({ bearer, uri: url.searchParams.get("uri") ?? "" });
  if (a === 403) return new Response(JSON.stringify({ error: { status: 403, message: "Player command failed: Premium required", reason: "PREMIUM_REQUIRED" } }), { status: 403 });
  if (a === 404) return new Response(JSON.stringify({ error: { status: 404, message: "Player command failed: No active device found", reason: "NO_ACTIVE_DEVICE" } }), { status: 404 });
  if (a === 429) return new Response("{}", { status: 429, headers: { "Retry-After": "1" } });
  return new Response(null, { status: a });
});

const app = () => createClient({ url: process.env.APP_DATABASE_URL as string });
async function sql(q: string, args: Record<string, string | number> = {}) {
  const c = app();
  try {
    return (await c.execute({ sql: q, args })).rows;
  } finally {
    c.close();
  }
}
const rowsTo = async (u: Uid) =>
  (await sql("SELECT status, reason, attempts FROM friend_queue WHERE to_uid = :u ORDER BY created_at, rowid", { u })).map((r) => ({
    status: r.status,
    reason: r.reason,
    attempts: Number(r.attempts),
  }));

/** Delivery ran up to `t`: the stamp as the pingers leave it, refreshed each minute (lane 72730: the
 *  sweep's expiry reads it, as the worker's delivery does). */
const live = (t: number) =>
  sql("INSERT INTO app_meta (key, value) VALUES ('friends_linking', :v) ON CONFLICT(key) DO UPDATE SET value = excluded.value", { v: `on:${t}` });
/** The daily sweep at `t`, with delivery running up to `t`. */
const sweepLive = async (t: number) => {
  await live(t);
  return friendSweeps(t);
};
const DAY = 86_400_000;

/** B's own step: B's client, as the tick's step builds it. */
const bStep = (deadline = Date.now() + 15_000) => {
  const sp = spotifyClient(B, async () => ({ uid: B, accessToken: "at-B" }), "tick", "friend-queue");
  return deliverHeld(B, (uri) => sp.addToQueue(uri), deadline);
};

beforeEach(async () => {
  useUserFiles();
  vi.stubEnv("SIGNUPS", "invite");
  vi.stubEnv("FRIENDS_LINKING", "on");
  vi.stubGlobal("fetch", fetchFake);
  fetchFake.mockClear();
  script = {};
  queued = [];
  tokens.map = {};
  tokens.reads = [];
  for (const u of [A, B, C]) await nameDb(u, DB(u));
  const a = forUserAt(A, DB(A));
  await a.storePlaylists([{ id: "pa", name: "mine", ownerId: "me-a", image: null, trackCount: SONGS.length }], "me-a");
  await a.storePlaylistTracks("pa", SONGS);
  await setFriendCode(B, "code-b", "Bee", NOW + 3_600_000, NOW);
  expect(await redeemFriendCode(A, "code-b", "Ay", "1234", NOW)).toMatchObject({ ok: true });
  expect(await acceptFriend(B, A, "1234", NOW)).toBe("linked");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("the immediate try", () => {
  it("an active device: delivered at once with B's token; A hears only 'Sent'", async () => {
    tokens.map[B] = "at-B";
    expect(await queueForFriend(A, B, song(0))).toEqual({ ok: true, message: "Sent to Bee." });
    expect(queued).toEqual([{ bearer: "at-B", uri: SONGS[0].uri }]);
    expect(await rowsTo(B)).toEqual([{ status: "delivered", reason: null, attempts: 0 }]);
    const a = await readFriendsView(A, NOW);
    expect(a.sent).toEqual([expect.objectContaining({ state: "sent", reason: null, title: "Song 0" })]);
    expect(JSON.stringify(a.sent)).not.toMatch(/delivered|status_at|statusAt/);
    expect((await readFriendsView(B, NOW)).received).toEqual([expect.objectContaining({ from: A, status: "delivered" })]);
  });

  it("no active device (404): held, and A hears the same 'Sent'", async () => {
    tokens.map[B] = "at-B";
    script["at-B"] = [404];
    expect(await queueForFriend(A, B, song(0))).toEqual({ ok: true, message: "Sent to Bee." });
    expect(await rowsTo(B)).toEqual([{ status: "held", reason: null, attempts: 1 }]);
  });

  it("no fresh token: held without a call to Spotify", async () => {
    expect(await queueForFriend(A, B, song(0))).toEqual({ ok: true, message: "Sent to Bee." });
    expect(fetchFake).not.toHaveBeenCalledWith(expect.stringContaining("/me/player/queue"), expect.anything());
    expect(queued).toEqual([]);
    expect(await rowsTo(B)).toEqual([{ status: "held", reason: null, attempts: 0 }]);
  });

  it("non-Premium: refused with the Premium sentence, never silently dropped", async () => {
    tokens.map[B] = "at-B";
    script["at-B"] = [403, 403]; // client.ts retries a 403 once; a non-Premium account refuses both
    expect(await queueForFriend(A, B, song(0))).toEqual({ ok: false, error: premiumSentence("Bee") });
    expect(await rowsTo(B)).toEqual([{ status: "refused", reason: "premium", attempts: 0 }]);
    expect((await readFriendsView(A, NOW)).sent[0]).toMatchObject({ state: "not-delivered", reason: "premium" });
  });

  it("a network failure is not repeated: one call, the song failed", async () => {
    tokens.map[B] = "at-B";
    script["at-B"] = ["hang"];
    expect(await queueForFriend(A, B, song(0))).toEqual({ ok: false, error: "Not delivered. Try again later." });
    expect(await rowsTo(B)).toEqual([{ status: "dropped", reason: "failed", attempts: 0 }]);
    expect(await bStep()).toBe(0);
    expect(queued).toEqual([]);
  });

  it("a 5xx is not repeated either", async () => {
    tokens.map[B] = "at-B";
    script["at-B"] = [502];
    expect(await queueForFriend(A, B, song(0))).toMatchObject({ ok: false });
    expect(await rowsTo(B)).toEqual([{ status: "dropped", reason: "failed", attempts: 0 }]);
  });

  it("a song not in the sender's library, or a uri that does not match it, is refused", async () => {
    expect(await queueForFriend(A, B, { uri: "spotify:track:zzz", title: "Nope", artist: "Art" })).toEqual({ ok: false, error: "That song isn't in your library." });
    expect(await queueForFriend(A, B, { uri: SONGS[1].uri, title: "Song 0", artist: "Art" })).toEqual({ ok: false, error: "That song isn't in your library." });
    expect(await rowsTo(B)).toEqual([]);
  });
});

describe("held songs, delivered by the receiver's own step", () => {
  it("in order, once the step saw a player", async () => {
    for (const i of [0, 1, 2]) await queueForFriend(A, B, song(i));
    expect(await bStep()).toBe(3);
    expect(queued.map((q) => q.uri)).toEqual([0, 1, 2].map((i) => SONGS[i].uri));
    expect(queued.every((q) => q.bearer === "at-B")).toBe(true);
    expect(await bStep()).toBe(0);
  });

  it("no device stops the rest until the next step; the fifth attempt drops it", async () => {
    await queueForFriend(A, B, song(0));
    await queueForFriend(A, B, song(1));
    script["at-B"] = [404, 404, 404, 404, 404];
    for (let i = 0; i < 4; i++) await bStep();
    expect(await rowsTo(B)).toEqual([
      { status: "held", reason: null, attempts: 4 },
      { status: "held", reason: null, attempts: 0 },
    ]);
    await bStep(); // the fifth 404 drops song 0; song 1 waits for the next step
    expect(await rowsTo(B)).toEqual([
      { status: "dropped", reason: "failed", attempts: 5 },
      { status: "held", reason: null, attempts: 0 },
    ]);
    expect(await bStep()).toBe(1);
  });

  it("non-Premium at delivery: refused, which the sender sees", async () => {
    await queueForFriend(A, B, song(0));
    script["at-B"] = [403, 403];
    await bStep();
    expect(await rowsTo(B)).toEqual([{ status: "refused", reason: "premium", attempts: 0 }]);
    expect((await readFriendsView(A, NOW)).sent[0]).toMatchObject({ state: "not-delivered", reason: "premium" });
  });

  it("past the step's deadline nothing is sent", async () => {
    await queueForFriend(A, B, song(0));
    expect(await bStep(Date.now() - 1)).toBe(0);
    expect(queued).toEqual([]);
  });

  it("DND on: new songs refused with the sentence, held ones dropped and never sent", async () => {
    await queueForFriend(A, B, song(0));
    await setDoNotDisturb(B, true, NOW);
    expect(await rowsTo(B)).toEqual([{ status: "dropped", reason: "dnd", attempts: 0 }]);
    expect(await queueForFriend(A, B, song(1))).toEqual({ ok: false, error: "Bee isn't taking songs right now." });
    expect(await bStep()).toBe(0);
    expect(queued).toEqual([]);
    await setDoNotDisturb(B, false, NOW);
    expect(await queueForFriend(A, B, song(1))).toMatchObject({ ok: true });
  });

  it("unlinked while held: the songs lose their content, leave both pages, and nothing is sent", async () => {
    await queueForFriend(A, B, song(0));
    expect(await removeFriend(B, A)).toBe(true);
    expect(await rowsTo(B)).toEqual([{ status: "dropped", reason: "unlinked", attempts: 0 }]);
    expect(await sql("SELECT uri, title, artist FROM friend_queue")).toEqual([expect.objectContaining({ uri: "", title: "", artist: "" })]);
    expect((await readFriendsView(A, NOW)).sent).toEqual([]);
    expect((await readFriendsView(B, NOW)).received).toEqual([]);
    expect(await bStep()).toBe(0);
    expect(queued).toEqual([]);
    // The bare rows go a day later.
    expect((await friendSweeps(Date.now() + 86_400_000 + 1000)).unlinkedRows).toBe(1);
    expect(await rowsTo(B)).toEqual([]);
  });

  it("the claim re-checks the link even when a held row outlived it", async () => {
    await queueForFriend(A, B, song(0));
    await sql("DELETE FROM friend_links");
    expect(await bStep()).toBe(0);
    expect(queued).toEqual([]);
  });

  it.each(["disabled", "needs_reconnect", "deleting"])("a sender or receiver that became %s while held: nothing is sent", async (status) => {
    await queueForFriend(A, B, song(0));
    await sql("UPDATE users SET status = :s WHERE uid = :u", { s: status, u: A });
    expect(await bStep()).toBe(0);
    await sql("UPDATE users SET status = 'active' WHERE uid = :u", { u: A });
    await sql("UPDATE users SET status = :s WHERE uid = :u", { s: status, u: B });
    expect(await bStep()).toBe(0);
    expect(queued).toEqual([]);
  });

  it("a third user's step never sends the pair's songs", async () => {
    await queueForFriend(A, B, song(0));
    const sp = spotifyClient(C, async () => ({ uid: C, accessToken: "at-C" }), "tick", "friend-queue");
    expect(await deliverHeld(C, (uri) => sp.addToQueue(uri), Date.now() + 15_000)).toBe(0);
    expect(queued).toEqual([]);
  });
});

describe("limits and sweeps", () => {
  it(`at most ${FRIEND_SEND_LIMITS.perHour} songs an hour per sender`, async () => {
    tokens.map[B] = "at-B";
    for (let i = 0; i < FRIEND_SEND_LIMITS.perHour; i++) expect(await queueForFriend(A, B, song(i))).toMatchObject({ ok: true });
    expect(await queueForFriend(A, B, song(30))).toEqual({ ok: false, error: "You've sent a lot of songs. Try again later." });
  });

  it("unlinking and linking again does not reset the limits", async () => {
    for (let i = 0; i < FRIEND_SEND_LIMITS.perHour; i++) expect(await queueForFriend(A, B, song(i))).toMatchObject({ ok: true });
    expect(await removeFriend(A, B)).toBe(true);
    await setFriendCode(B, "code-b2", "Bee", NOW + 3_600_000, NOW);
    expect(await redeemFriendCode(A, "code-b2", "Ay", "5678", NOW + 1)).toMatchObject({ ok: true });
    expect(await acceptFriend(B, A, "5678", NOW + 1)).toBe("linked");
    expect(await queueForFriend(A, B, song(30))).toEqual({ ok: false, error: "You've sent a lot of songs. Try again later." });
  });

  it("the held cap counts only my songs for this friend, and answers as the limits do", async () => {
    const old = NOW - 2 * 86_400_000; // outside the hour and day windows
    const held = (from: Uid, i: number) =>
      sql(
        `INSERT INTO friend_queue (id, from_uid, to_uid, uri, title, artist, status, reason, attempts, created_at, status_at)
         VALUES (:id, :f, :t, 'spotify:track:x', 'x', 'x', 'held', NULL, 0, :at, :at)`,
        { id: `${from}-${i}`, f: from, t: B, at: old },
      );
    // Another sender's backlog changes nothing for A.
    for (let i = 0; i < FRIEND_SEND_LIMITS.heldPerPair; i++) await held(C, i);
    expect(await queueForFriend(A, B, song(0))).toMatchObject({ ok: true, message: "Sent to Bee." });
    for (let i = 1; i < FRIEND_SEND_LIMITS.heldPerPair; i++) await held(A, i);
    const r = await queueForFriend(A, B, song(1));
    expect(r).toEqual({ ok: false, error: "You've sent a lot of songs. Try again later." });
    expect(JSON.stringify(r)).not.toContain("Bee");
  });

  it("no held song expires under SIGNUPS=owner, and the 7 days count from the send while delivery runs (lane 72716)", async () => {
    await queueForFriend(A, B, song(0));
    vi.stubEnv("SIGNUPS", "owner");
    expect((await sweepLive(Date.now() + 30 * DAY)).expired).toBe(0);
    expect(await rowsTo(B)).toEqual([{ status: "held", reason: null, attempts: 0 }]);
    vi.stubEnv("SIGNUPS", "invite");
    await sql("DELETE FROM app_meta WHERE key = 'friends_linking'");
    expect((await sweepLive(Date.now() + 6 * DAY)).expired).toBe(0);
    expect((await sweepLive(Date.now() + 7 * DAY + 1000)).expired).toBe(1);
    expect(await rowsTo(B)).toEqual([{ status: "dropped", reason: "expired", attempts: 0 }]);
  });

  // Lane 72730, review of 72716 item 2: delivery and expiry read one signal, the stamp the worker
  // delivers by. Vercel's environment saying on does not expire a song the worker could not deliver.
  it.each([
    ["no stamp (a deployment before lane 72716, or none yet)", null],
    ["a stamp gone stale (no ping for 10 minutes)", (t: number) => `on:${t - 10 * 60_000 - 1}`],
    ["the switch stamped off", (t: number) => `off:${t - DAY}`],
    ["a stamp too far ahead", (t: number) => `on:${t + 10 * 60_000}`],
  ])("no held song expires while the worker's stamp pauses delivery, whatever Vercel's environment says: %s (lane 72730)", async (_, v) => {
    await queueForFriend(A, B, song(0));
    const t = Date.now() + 30 * DAY;
    if (v) await sql("INSERT INTO app_meta (key, value) VALUES ('friends_linking', :v)", { v: v(t) });
    vi.stubEnv("FRIENDS_LINKING", "on");
    expect((await friendSweeps(t)).expired).toBe(0);
    expect(await rowsTo(B)).toEqual([{ status: "held", reason: null, attempts: 0 }]);
  });

  // Lane 72730, review of 72716 item 3: the 7 days count only time delivery ran.
  describe("a pause longer than 7 days", () => {
    const resume = (t: number) => stampFriendsLinking(true, t);

    it("a song sent before the pause keeps the running days it had left; the sender never hears 'expired' for the pause", async () => {
      const t0 = Date.now();
      await queueForFriend(A, B, song(0));
      await live(t0 + 2 * DAY); // ran 2 days, then no ping
      const r = t0 + 12 * DAY; // 10 days paused
      await resume(r);
      expect((await friendSweeps(r + 60_000)).expired).toBe(0);
      expect((await readFriendsView(A, NOW)).sent[0]).toMatchObject({ state: "sent" });
      // 2 days and 10 minutes ran before the pause (the worker delivers by the stamp until it is
      // FRIENDS_LINKING_FRESH_MS old; lane 72737): 5 days less 10 minutes after it.
      expect((await sweepLive(r + 5 * DAY - 11 * 60_000)).expired).toBe(0);
      expect((await sweepLive(r + 5 * DAY - 9 * 60_000)).expired).toBe(1);
    });

    // Lane 72737, review of 72730: the expiry accounting.
    it("a resume from a stale on stamp counts the pause from when delivery stopped, its time plus the 10 fresh minutes", async () => {
      const t0 = Date.now();
      await queueForFriend(A, B, song(0));
      await live(t0 + 2 * DAY);
      const r = t0 + 12 * DAY;
      await resume(r);
      const [row] = await sql("SELECT created_at, clock_at FROM friend_queue");
      expect(Number(row.clock_at)).toBe(Number(row.created_at) + (r - (t0 + 2 * DAY + FRIENDS_LINKING_FRESH_MS)));
    });

    it("an off write over a stale on stamp keeps the dead-pinger stretch out of the 7 days", async () => {
      const t0 = Date.now();
      await queueForFriend(A, B, song(0));
      await live(t0 + DAY); // ran a day, then no ping for 4 days
      await stampFriendsLinking(false, t0 + 5 * DAY);
      const r = t0 + 11 * DAY;
      await resume(r);
      const [row] = await sql("SELECT created_at, clock_at FROM friend_queue");
      // Paused from t0 + DAY + 10 minutes, the last moment the worker delivered, to r.
      expect(Number(row.clock_at)).toBe(Number(row.created_at) + (r - (t0 + DAY + FRIENDS_LINKING_FRESH_MS)));
      expect((await sweepLive(r + 6 * DAY - 11 * 60_000)).expired).toBe(0);
      expect((await sweepLive(r + 6 * DAY - 9 * 60_000)).expired).toBe(1);
    });

    it("an off write over a live on stamp moves no clock", async () => {
      const t0 = Date.now();
      await queueForFriend(A, B, song(0));
      await live(t0 + DAY);
      await stampFriendsLinking(false, t0 + DAY + 60_000);
      const [row] = await sql("SELECT created_at, clock_at FROM friend_queue");
      expect(row.clock_at).toBeNull();
    });

    it("the grace is never longer than the pause: a short gap gives back only its own length, so repeated gaps keep nothing alive", async () => {
      const t0 = Date.now();
      await queueForFriend(A, B, song(0));
      const stop = t0 + 7 * DAY - 60 * 60_000; // an hour to go at the last ping
      await live(stop);
      // Delivery ran until stop + 10 minutes (50 minutes to go), then paused 5 minutes.
      const r = stop + FRIENDS_LINKING_FRESH_MS + 5 * 60_000;
      await resume(r);
      const [row] = await sql("SELECT created_at, clock_at FROM friend_queue");
      expect(Number(row.clock_at)).toBe(Number(row.created_at) + 5 * 60_000);
      expect((await sweepLive(r + 49 * 60_000)).expired).toBe(0);
      expect((await sweepLive(r + 51 * 60_000)).expired).toBe(1);
    });

    it("a resume after a missing stamp still gives the full day of grace", async () => {
      const t0 = Date.now();
      await queueForFriend(A, B, song(0));
      await sql("DELETE FROM app_meta WHERE key = 'friends_linking'");
      const r = t0 + 7 * DAY - 60 * 60_000;
      await resume(r);
      expect((await sweepLive(r + 23 * 60 * 60_000)).expired).toBe(0);
      expect((await sweepLive(r + DAY + 60_000)).expired).toBe(1);
    });

    it("an off switch pauses from the time it went off; a second ping of the resume moves nothing", async () => {
      const t0 = Date.now();
      await queueForFriend(A, B, song(0));
      await live(t0 + DAY);
      await stampFriendsLinking(false, t0 + DAY + 30_000);
      await stampFriendsLinking(false, t0 + 3 * DAY); // still off: keeps the time it went off
      const r = t0 + 11 * DAY;
      await resume(r);
      await resume(r + 30_000);
      await resume(r + 2 * 60_000);
      const [row] = await sql("SELECT created_at, clock_at FROM friend_queue");
      expect(Number(row.clock_at)).toBe(Number(row.created_at) + (r - (t0 + DAY + 30_000)));
      expect((await sweepLive(r + 6 * DAY - 60_000)).expired).toBe(0);
      expect((await sweepLive(r + 6 * DAY + 60_000)).expired).toBe(1);
    });

    it("a song sent during the pause gets its 7 days from the resume", async () => {
      const t0 = Date.now();
      await live(t0 - 9 * DAY); // delivery stopped 9 days ago
      await queueForFriend(A, B, song(0)); // sent now, while paused
      const r = t0 + DAY;
      await resume(r);
      expect((await sweepLive(r + 7 * DAY - 60_000)).expired).toBe(0);
      expect((await sweepLive(r + 7 * DAY + 60_000)).expired).toBe(1);
    });

    it("a song with less than a day left when delivery paused gets a day after the resume, and B's step delivers it first", async () => {
      const t0 = Date.now();
      await queueForFriend(A, B, song(0));
      await live(t0 + 7 * DAY - 60 * 60_000); // an hour to go
      const r = t0 + 20 * DAY;
      await resume(r);
      expect((await sweepLive(r + 23 * 60 * 60_000)).expired).toBe(0);
      expect(await bStep()).toBe(1);
      expect(queued).toEqual([{ bearer: "at-B", uri: SONGS[0].uri }]);
      expect(await rowsTo(B)).toEqual([{ status: "delivered", reason: null, attempts: 0 }]);
      expect((await sweepLive(r + DAY + 60_000)).expired).toBe(0);
    });
  });

  it("a song held 7 days expires, a stuck send fails, a final row goes 7 days later", async () => {
    await queueForFriend(A, B, song(0));
    const out = await sweepLive(Date.now() + 7 * 86_400_000 + 1000);
    expect(out.expired).toBe(1);
    expect(await rowsTo(B)).toEqual([{ status: "dropped", reason: "expired", attempts: 0 }]);
    expect((await readFriendsView(A, NOW)).sent[0]).toMatchObject({ state: "not-delivered", reason: "expired" });
    await sql("UPDATE friend_queue SET status = 'sending', status_at = 0");
    expect((await friendSweeps(Date.now())).stuck).toBe(1);
    await friendSweeps(Date.now() + 8 * 86_400_000);
    expect(await rowsTo(B)).toEqual([]);
  });
});
