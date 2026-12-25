// Lane 72777 (J4, J5 of the Jan 7, 2027 build list). Spotify's February 2026 changelog lists `PUT /me/tracks`
// and `DELETE /playlists/{id}/followers` as removed and names `PUT` and `DELETE /me/library` in their place.
// The Personal spec puts `uris` in the QUERY for both; June 2026's attempt sent it as a JSON body and was
// reverted (cec79c2b). Known answers, the real Service, Resources and HttpClient over a scripted Spotify that
// answers the library endpoint as the spec does (400 without a `uris` query, 404 on the removed paths):
// - each method sends exactly one request: its method, its URL, no body, no Content-Type;
// - 400, 401, 403, 404 and 5xx answers reach the caller as SpotifyError with that status (a 403 after the
//   client's one retry), and Save to Liked Songs says its own sentences for them;
// - a failed fill whose unfollow is refused still answers the fill's error.
// Global fetch is scripted, so nothing reaches Spotify.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Service } from "@/lib/spotify/service";
import { spotifyScopes } from "@/lib/scopes";
import { copy } from "./copy-text";

vi.mock("next/server", () => ({ after: () => {} }));
vi.mock("@/lib/require-user", async () => {
  const { ownerUid } = await import("./owner-store");
  return { requireActionUser: async () => ({ uid: ownerUid(), admin: true }) };
});
vi.mock("@/lib/auth", async () => {
  const { ownerUid } = await import("./owner-store");
  const t = async () => ({ uid: ownerUid(), accessToken: "t" });
  return { signIn: async () => {}, signOut: async () => {}, spotifyAccessTokenFor: t, readSpotifyAccessToken: t, getValidAccessTokenFor: t };
});

const TRACK = "4uLU6hMCjMI75M1A2tKUQC";
const LIST = "37i9dQZF1DXcBWIGoYBM5M";
const SAVE_URL = `https://api.spotify.com/v1/me/library?uris=spotify%3Atrack%3A${TRACK}`;
const UNFOLLOW_URL = `https://api.spotify.com/v1/me/library?uris=spotify%3Aplaylist%3A${LIST}`;

type Sent = { method: string; url: string; body: unknown; contentType: string | null };
/** `refuse` answers the library endpoint with that status; `add` the fill of a new playlist. */
function spotify(o: { refuse?: number; add?: number } = {}) {
  const sent: Sent[] = [];
  const err = (status: number) => Response.json({ error: { status, message: `scripted ${status}` } }, { status });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    sent.push({ method, url, body: init?.body, contentType: new Headers(init?.headers).get("Content-Type") });
    const u = new URL(url);
    if (u.pathname === "/v1/me/library" && (method === "PUT" || method === "DELETE")) {
      if (o.refuse) return err(o.refuse);
      return u.searchParams.get("uris") ? new Response(null, { status: 200 }) : err(400);
    }
    if (u.pathname === "/v1/me/playlists" && method === "POST") return Response.json({ id: LIST }, { status: 201 });
    if (u.pathname === `/v1/playlists/${LIST}/items` && method === "POST" && o.add) return err(o.add);
    return err(404);
  });
  return sent;
}
const library = (sent: Sent[]) => sent.filter((s) => s.url.includes("/me/library"));

/** Runs `p` on the fake clock (a 403's half-second retry included). */
async function outcome<T>(p: Promise<T>): Promise<{ value?: T; error?: unknown }> {
  const settled = p.then((value) => ({ value }), (error: unknown) => ({ error }));
  await vi.advanceTimersByTimeAsync(5_000);
  return settled;
}

beforeEach(() => void vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] }));
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("72777: the library endpoint's requests", () => {
  it("saveTrack: PUT /me/library, the track's URI in the query, no body", async () => {
    const sent = spotify();
    expect(await outcome(new Service("t").saveTrack(TRACK))).toEqual({ value: undefined });
    expect(sent).toEqual([{ method: "PUT", url: SAVE_URL, body: undefined, contentType: null }]);
  });

  it("unfollowPlaylist: DELETE /me/library, the playlist's URI in the query, no body", async () => {
    const sent = spotify();
    expect(await outcome(new Service("t").unfollowPlaylist(LIST))).toEqual({ value: undefined });
    expect(sent).toEqual([{ method: "DELETE", url: UNFOLLOW_URL, body: undefined, contentType: null }]);
  });

  // Corrected by lane 72780 (review 72779, R2): this case took an encoded comma as safe, but Spotify splits the
  // decoded list, so `a,spotify:track:b` was two URIs. An id that is not plain base62 is refused before any request.
  it("an id that is not plain base62 is refused, and nothing is sent", async () => {
    const sent = spotify();
    for (const id of ["", `${TRACK},spotify:playlist:${LIST}`, "a&x=1", "a:b", "a%2Cb", "a b", `${TRACK}\n`]) {
      for (const run of [(s: Service) => s.saveTrack(id), (s: Service) => s.unfollowPlaylist(id)]) {
        const { error } = await outcome(run(new Service("t")));
        expect(String(error)).toMatch(/^Error: not a Spotify (track|playlist) id$/);
      }
    }
    expect(sent).toEqual([]);
  });
});

describe("72777: the library endpoint's refusals", () => {
  for (const [status, sends] of [[400, 1], [401, 1], [403, 2], [404, 1], [500, 1], [503, 1]] as const) {
    it(`${status}: both calls throw it after ${sends} send(s)`, async () => {
      for (const [run, url] of [
        [(s: Service) => s.saveTrack(TRACK), SAVE_URL],
        [(s: Service) => s.unfollowPlaylist(LIST), UNFOLLOW_URL],
      ] as const) {
        const sent = spotify({ refuse: status });
        const r = await outcome(run(new Service("t")));
        expect(r.error).toMatchObject({ name: "SpotifyError", status });
        expect(sent.map((s) => s.url)).toEqual(Array(sends).fill(url));
      }
    });
  }

  it("Save to Liked Songs: ok on 200, the sign-in sentence on 403, the plain one on 400", async () => {
    const { saveToLikedAction } = await import("@/app/(app)/actions");
    let sent = spotify();
    expect((await outcome(saveToLikedAction(process.env.OWNER_UID as string, TRACK))).value).toEqual({ ok: true });
    expect(library(sent).map((s) => `${s.method} ${s.url}`)).toEqual([`PUT ${SAVE_URL}`]);
    sent = spotify({ refuse: 403 });
    expect((await outcome(saveToLikedAction(process.env.OWNER_UID as string, TRACK))).value).toEqual({ ok: false, error: copy("ER27") });
    sent = spotify({ refuse: 400 });
    expect((await outcome(saveToLikedAction(process.env.OWNER_UID as string, TRACK))).value).toEqual({ ok: false, error: copy("ER28") });
    expect(library(sent)).toHaveLength(1);
  });

  it("a failed fill unfollows the new playlist, and a refused unfollow leaves the fill's error as the answer", async () => {
    for (const refuse of [undefined, 400]) {
      const sent = spotify({ add: 500, refuse });
      const r = await outcome(new Service("t").createFilled("Mix", [`spotify:track:${TRACK}`]));
      expect(r.error).toMatchObject({ name: "SpotifyError", status: 500 });
      expect(library(sent).map((s) => `${s.method} ${s.url}`)).toEqual([`DELETE ${UNFOLLOW_URL}`]);
    }
  });
});

describe("72777: the permission for GET /me/player/currently-playing", () => {
  it("is not asked for, and no code calls that endpoint", () => {
    expect(spotifyScopes().split(" ")).not.toContain("user-read-currently-playing");
    expect(spotifyScopes().split(" ")).toContain("user-read-playback-state");
    const src = path.resolve(__dirname, "../src");
    const hits = (readdirSync(src, { recursive: true }) as string[])
      .filter((f) => /\.tsx?$/.test(f))
      .filter((f) =>
        readFileSync(path.join(src, f), "utf8")
          .split("\n")
          .some((l) => !/^\s*(\/\/|\/?\*)/.test(l) && l.includes("/me/player/currently-playing")),
      );
    expect(hits).toEqual([]);
  });
});
