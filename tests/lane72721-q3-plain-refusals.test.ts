// Rem's call 3 A (Dec 23, 2026; 8472-3, 70159-1, 7898-5, 7994-3): no toast shows Spotify's text or
// JSON. A refusal maps to one of messages.ts's sentences: a deleted playlist says so, a 429 says only
// to try again shortly (the app's own pacing, never Spotify's fault), anything else is the vague
// sentence. The status and body go to client_metrics as a server-error row, ids scrubbed.
// Before this change each case below answered Spotify's body, and Resume's 404 "No active device".
//
// Real actions -> getSpotify -> Service -> Resources -> HttpClient over a scripted fetch; the store
// is the throwaway SQLite file from tests/setup.ts. The 429 case runs last: it leaves client.ts's
// module-scoped cooldown set.
import { createClient } from "@libsql/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PLAYLIST_GONE, SOMETHING_WENT_WRONG, TRY_AGAIN_SHORTLY } from "@/lib/spotify/messages";
import { ownerStore } from "./owner-store";

vi.mock("next/server", () => ({
  after: (cb: () => unknown) => {
    pending.push(Promise.resolve().then(cb));
  },
}));
vi.mock("next/navigation", () => ({
  unstable_rethrow: () => {},
  redirect: () => {
    throw new Error("REDIRECT /login");
  },
}));
vi.mock("@/lib/require-user", async () => {
  const { ownerUid } = await import("./owner-store");
  return { requireActionUser: async () => ({ uid: ownerUid(), admin: true }) };
});
vi.mock("@/lib/auth", async () => {
  const { ownerUid } = await import("./owner-store");
  const t = async () => ({ uid: ownerUid(), accessToken: "t" });
  return {
    signIn: async () => {},
    signOut: async () => {},
    spotifyAccessTokenFor: t,
    readSpotifyAccessToken: t,
    getValidAccessTokenFor: t,
  };
});

const pending: Promise<unknown>[] = [];
const PL_ID = "Q3gonePlaylistId000001"; // 22 characters, as a real id: the log must not keep it
const track = (id: string) => ({
  id,
  artist: "Artist",
  title: `Song ${id}`,
  uri: `spotify:track:${id}`,
  album: "Album",
  albumImage: null,
  durationMs: 200_000,
});

// `answers`: a path -> [status, body]. Anything else answers 500 "unscripted".
function scriptedSpotify(answers: Record<string, [number, unknown]>) {
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const key = `${init?.method ?? "GET"} ${url.pathname.replace("/v1", "")}`;
    const hit = answers[key];
    if (!hit) return new Response("unscripted", { status: 500 });
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (hit[0] === 429) headers["Retry-After"] = "1";
    return new Response(JSON.stringify(hit[1]), { status: hit[0], headers });
  });
}
const spotifyBody = (status: number, message: string, reason?: string) => ({
  error: { status, message, ...(reason ? { reason } : {}) },
});

async function settle<T>(p: Promise<T>): Promise<T> {
  await vi.runAllTimersAsync();
  const out = await p;
  await Promise.all(pending.splice(0));
  return out;
}

async function serverErrors(): Promise<{ page: string; meta: string }[]> {
  const c = createClient({ url: process.env.TURSO_DATABASE_URL as string });
  try {
    const r = await c.execute("SELECT page, meta FROM client_metrics WHERE event = 'server-error' ORDER BY id");
    return r.rows.map((x) => ({ page: String(x.page), meta: String(x.meta) }));
  } catch {
    return [];
  } finally {
    c.close();
  }
}

// No sentence a user sees may hold Spotify's JSON, its message, or blame it for a rate limit.
function expectPlain(text: string) {
  expect(text).not.toMatch(/[{}]|"error"|status|rate limit|rate-limit/i);
}

describe("call 3: Spotify refusals in plain words", () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    await ownerStore().storePlaylistTracks("q3base", [track("q3a"), track("q3b")]);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("Subtract: a 500 on a live read is the vague sentence, and the server logs status and body", async () => {
    scriptedSpotify({ [`GET /playlists/${PL_ID}/items`]: [500, spotifyBody(500, "Server error q3marker")] });
    const { subtractPreviewAction } = await import("@/app/(app)/actions");
    const out = await settle(subtractPreviewAction(process.env.OWNER_UID as string, "q3base", [{ id: PL_ID, name: "X" }]));
    expect(out).toEqual({ ok: false, error: SOMETHING_WENT_WRONG });
    const row = (await serverErrors()).find((r) => r.meta.includes("q3marker"));
    expect(row?.page).toBe("action:subtractPreview");
    expect(row?.meta).toMatch(/^spotify 500 .*Server error q3marker/);
    expect(row?.meta).not.toContain(PL_ID);
  });

  it("Subtract: a 404 on a live read says the playlist no longer exists", async () => {
    // Read before (a stored snapshot): only then is a 404 a deleted playlist (review of lane 72721, item 4).
    await ownerStore().storePlaylistTracks(PL_ID, [], "snap-q3");
    scriptedSpotify({ [`GET /playlists/${PL_ID}/items`]: [404, spotifyBody(404, "Resource not found")] });
    const { subtractPreviewAction } = await import("@/app/(app)/actions");
    const out = await settle(subtractPreviewAction(process.env.OWNER_UID as string, "q3base", [{ id: PL_ID, name: "X" }]));
    expect(out).toEqual({ ok: false, error: PLAYLIST_GONE });
  });

  it("Merge: a deleted source says the playlist no longer exists", async () => {
    // Read before (a stored snapshot): only then is a 404 a deleted playlist (review of lane 72721, item 4).
    await ownerStore().storePlaylistTracks("q3gone", [], "snap-q3gone");
    scriptedSpotify({ "GET /playlists/q3gone": [404, spotifyBody(404, "Resource not found")] });
    const { mergeAction } = await import("@/app/(app)/actions");
    const out = await settle(mergeAction(process.env.OWNER_UID as string, ["q3gone", "q3base"]));
    expect(out).toEqual({ ok: false, error: PLAYLIST_GONE });
  });

  it("Resume: a deleted, never-cached playlist says it no longer exists, not No active device", async () => {
    // Read before (a stored snapshot): only then is a 404 a deleted playlist (review of lane 72721, item 4).
    await ownerStore().storePlaylistTracks("q3resgone", [], "snap-q3resgone");
    scriptedSpotify({ "GET /playlists/q3resgone/items": [404, spotifyBody(404, "Resource not found")] });
    const { resumePlaylistAction } = await import("@/app/(app)/actions");
    const out = await settle(resumePlaylistAction(process.env.OWNER_UID as string, "q3resgone"));
    expect(out).toEqual({ ok: false, error: PLAYLIST_GONE });
  });

  it("a player refusal's reason picks the sentence and is never shown", async () => {
    scriptedSpotify({ "PUT /me/player/play": [403, spotifyBody(403, "Restriction violated", "UNKNOWN")] });
    const { playTrackAction } = await import("@/app/(app)/actions");
    const out = await settle(playTrackAction(process.env.OWNER_UID as string, "spotify:track:q3t"));
    expect(out.ok).toBe(false);
    const error = (out as { error: string }).error;
    expect(error).not.toMatch(/Restriction violated|UNKNOWN/);
    expectPlain(error);
  });

  // Last: a 429 leaves client.ts's module-scoped cooldown set.
  it("Subtract: a 429 says only to try again shortly", async () => {
    scriptedSpotify({ [`GET /playlists/${PL_ID}/items`]: [429, spotifyBody(429, "API rate limit exceeded")] });
    const { subtractPreviewAction } = await import("@/app/(app)/actions");
    const out = await settle(subtractPreviewAction(process.env.OWNER_UID as string, "q3base", [{ id: PL_ID, name: "X" }]));
    expect(out).toEqual({ ok: false, error: TRY_AGAIN_SHORTLY });
    expectPlain(TRY_AGAIN_SHORTLY);
    expect(TRY_AGAIN_SHORTLY).not.toMatch(/spotify/i);
  });
});
