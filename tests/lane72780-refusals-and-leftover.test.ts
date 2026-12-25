// Lane 72780, review 72779's item 1, the cases its own tests do not reach. Real actions, Service, Resources and
// HttpClient over a scripted fetch, the throwaway store. Known answers:
// - Save to Liked Songs refused with 401, 403 or 503: one server-error row with the status and Spotify's reason, no
//   access token and no song id in it, and the sentence each had before;
// - Save diff, Merge and Clean, the fill refused and the unfollow refused too: the failure's sentence, then
//   PLAYLIST_LEFT, and one row for each refusal, the unfollow's under its own source;
// - Clean's backup fill refused, only the cleaned playlist's unfollow refused: PLAYLIST_LEFT too;
// - the unfollow goes through: the failure's sentence alone, and no unfollow row;
// - a dropped connection on the unfollow is told and logged as a refusal is.
import { createClient } from "@libsql/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PLAYLIST_LEFT, SOMETHING_WENT_WRONG } from "@/lib/spotify/messages";
import type { Track } from "@/lib/spotify/types";
import { ownerStore } from "./owner-store";
import { copy } from "./copy-text";

const TOKEN = "BQsecretAccessToken72780";
const pending: Promise<unknown>[] = [];
vi.mock("next/server", () => ({ after: (cb: () => unknown) => void pending.push(Promise.resolve().then(cb)) }));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("@/lib/require-user", async () => {
  const { ownerUid } = await import("./owner-store");
  return { requireActionUser: async () => ({ uid: ownerUid(), admin: true }) };
});
vi.mock("@/lib/auth", async () => {
  const { ownerUid } = await import("./owner-store");
  const t = async () => ({ uid: ownerUid(), accessToken: "BQsecretAccessToken72780" });
  return { signIn: async () => {}, signOut: async () => {}, spotifyAccessTokenFor: t, readSpotifyAccessToken: t, getValidAccessTokenFor: t };
});
const actions = await import("@/app/(app)/actions");
const { clearUserBuckets } = await import("@/lib/user-bucket");

const TRACK = "4uLU6hMCjMI75M1A2tKUQC";
type Script = { library?: (n: number, uri: string) => number | "drop"; add?: (n: number) => number };
/** `library` and `add` answer the n-th call (1-based) to the library endpoint and to a playlist's items. */
function spotify(o: Script) {
  let libs = 0;
  let adds = 0;
  let made = 0;
  const answer = (status: number, what: string) =>
    status < 300 ? Response.json({}, { status }) : Response.json({ error: { status, message: `${what} says ${status}` } }, { status });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const u = new URL(String(input));
    const method = init?.method ?? "GET";
    if (u.pathname === "/v1/me/library") {
      const s = o.library?.(++libs, u.searchParams.get("uris")!) ?? 200;
      if (s === "drop") throw new TypeError("library fetch failed");
      return answer(s, "library");
    }
    if (u.pathname === "/v1/me/playlists" && method === "POST") return Response.json({ id: `new${++made}` }, { status: 201 });
    if (method === "POST" && u.pathname.endsWith("/items")) return answer(o.add?.(++adds) ?? 201, "fill");
    if (method === "GET" && u.pathname.endsWith("/items")) {
      return Response.json({ items: [{ item: { id: "s1", uri: "spotify:track:s1", name: "S", type: "track", artists: [{ name: "A" }] } }], total: 1, next: null });
    }
    if (method === "GET" && u.pathname.startsWith("/v1/playlists/")) {
      return Response.json({ id: "src", name: "Road", snapshot_id: "s0", owner: { id: "me" }, items: { total: 3 } });
    }
    return answer(404, "unscripted");
  });
}

async function settle<T>(p: Promise<T>): Promise<T> {
  const out = p.then((value) => ({ value }), (error: unknown) => ({ error }));
  await vi.advanceTimersByTimeAsync(20_000);
  const r = await out;
  await Promise.all(pending.splice(0));
  if ("error" in r) throw r.error;
  return r.value;
}
async function rows(): Promise<string[]> {
  const c = createClient({ url: process.env.TURSO_DATABASE_URL as string });
  try {
    const r = await c.execute("SELECT page, meta FROM client_metrics WHERE event = 'server-error' ORDER BY rowid");
    return r.rows.map((x) => `${x.page} ${x.meta}`);
  } catch {
    return []; // no row was ever written: the table is not there yet
  } finally {
    c.close();
  }
}
/** The rows `run` added. */
async function added(run: () => Promise<unknown>) {
  const before = (await rows()).length;
  const out = await run();
  return { out, log: (await rows()).slice(before) };
}

const track = (id: string): Track => ({ id, uri: `spotify:track:${id}`, title: id, artist: "Artist", album: "Album", albumImage: null, durationMs: 1000 });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  clearUserBuckets();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("72780: a refused Save to Liked Songs", () => {
  it.each([
    [401, copy("ER28")],
    [403, copy("ER27")],
    [503, copy("ER28")],
  ])("%i: one row with the status and reason, no token, no song id", async (status, sentence) => {
    spotify({ library: () => status });
    const { out, log } = await added(() => settle(actions.saveToLikedAction(process.env.OWNER_UID as string, TRACK)));
    expect(out).toEqual({ ok: false, error: sentence });
    expect(log).toHaveLength(1);
    expect(log[0]).toMatch(new RegExp(`^action:saveToLiked spotify ${status} .*library says ${status}`));
    expect(log[0]).not.toContain(TOKEN);
    expect(log[0]).not.toContain(TRACK);
  });
});

describe("72780: a playlist that could not be taken back is told and logged", () => {
  const told = { ok: false, error: `${SOMETHING_WENT_WRONG} ${PLAYLIST_LEFT}` };
  const plain = { ok: false, error: SOMETHING_WENT_WRONG };
  const saveDiff = () => settle(actions.saveCompareDiffAction(process.env.OWNER_UID as string, "Diff", ["spotify:track:x"]));

  it("Save diff: told, one row per refusal", async () => {
    spotify({ add: () => 500, library: () => 400 });
    const { out, log } = await added(saveDiff);
    expect(out).toEqual(told);
    expect(log.map((l) => l.split(" ").slice(0, 3).join(" ")).sort()).toEqual([
      "action:saveCompareDiff spotify 500",
      "action:saveCompareDiff:unfollow spotify 400",
    ]);
    expect(log.join()).toContain("library says 400");
    expect(log.join()).not.toContain(TOKEN);
  });

  it("Save diff, the unfollow goes through: the failure's sentence alone, no unfollow row", async () => {
    spotify({ add: () => 500 });
    const { out, log } = await added(saveDiff);
    expect(out).toEqual(plain);
    expect(log.filter((l) => l.includes(":unfollow"))).toEqual([]);
  });

  it("Save diff, the unfollow's connection drops: told, and logged by its error", async () => {
    spotify({ add: () => 500, library: () => "drop" });
    const { out, log } = await added(saveDiff);
    expect(out).toEqual(told);
    expect(log.filter((l) => l.includes(":unfollow"))).toEqual(["action:saveCompareDiff:unfollow TypeError: library fetch failed"]);
  });

  it("Merge: told", async () => {
    spotify({ add: () => 500, library: () => 401 });
    const { out, log } = await added(() => settle(actions.mergeAction(process.env.OWNER_UID as string, ["m1", "m2"])));
    expect(out).toEqual(told);
    expect(log.join()).toMatch(/action:merge:unfollow spotify 401/);
  });

  describe("Clean", () => {
    const store = ownerStore();
    beforeEach(async () => {
      await store.setLibrarySyncedAt();
      await store.storeSavedTracks([track("b")]);
      await store.storePlaylistTracks("ct72780", [track("a"), track("b"), track("c")], "s0");
    });
    const clean = () => settle(actions.startCleanAction(process.env.OWNER_UID as string, "ct72780", true));

    it("the cleaned playlist's fill and unfollow refused: told, logged", async () => {
      spotify({ add: () => 500, library: () => 403 });
      const { out, log } = await added(clean);
      expect(out).toEqual(told);
      expect(log.join()).toMatch(/action:clean:unfollow spotify 403/);
    });

    it("the backup's fill refused and only the cleaned playlist stays: told", async () => {
      spotify({ add: (n) => (n === 1 ? 201 : 500), library: (_n, uri) => (uri.endsWith("new1") ? 400 : 200) });
      expect((await added(clean)).out).toEqual(told);
    });

    it("both taken back: the failure's sentence alone", async () => {
      spotify({ add: (n) => (n === 1 ? 201 : 500) });
      expect((await added(clean)).out).toEqual(plain);
    });
  });
});
