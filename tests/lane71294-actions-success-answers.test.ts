// Lane 71364, findings 71294-1 and 71294-2 (lane 71294's seeded random mutant sample of (app)/actions.ts,
// mutants M17 and M27). The success answers of the two search-row player actions were held by no test:
// src/app/(app)/actions.ts:409 `return { ok: true };` in playTrackAction and :392 `return { ok: true };` in
// addToQueueAction each passed the full npm test as `{ ok: false }`, so every "Play now" and "Add to queue"
// that Spotify accepts would toast "Something went wrong" (track-context-menu.tsx:155 and :173) and Play now
// would skip the bar's optimistic update (np-change.ts:123 `if (r.ok) show(startedAt, r);`).
//
// Harness copied from lane70246-player-actions-and-resume.test.ts: real actions -> getSpotify -> Service ->
// Resources -> HttpClient over a scripted fetch that answers 204 and records each player command (here with
// the query string too, which carries the queue's uri); the store is the throwaway SQLite file from
// tests/setup.ts.
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next/server", () => ({ after: () => {} }));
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

type Sent = { method: string; path: string; search: string; body: unknown };

// Every call answers 204 and is recorded.
function scriptedPlayer() {
  const sent: Sent[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = init?.method ?? "GET";
    const path = url.pathname.replace("/v1", "");
    sent.push({ method, path, search: url.search, body: init?.body ? JSON.parse(String(init.body)) : null });
    return new Response(null, { status: 204 });
  });
  return sent;
}

const actions = () => import("@/app/(app)/actions");

describe("71294-1 and 71294-2: a player command Spotify accepts answers ok", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("71294-1: playTrackAction answers { ok: true } after the play PUT's 204, and the PUT names only that track", async () => {
    const sent = scriptedPlayer();
    expect(await (await actions()).playTrackAction(process.env.OWNER_UID as string, "spotify:track:t1")).toEqual({ ok: true });
    expect(sent).toEqual([{ method: "PUT", path: "/me/player/play", search: "", body: { uris: ["spotify:track:t1"] } }]);
  });

  it("71294-2: addToQueueAction answers { ok: true } after the queue POST's 204, one POST naming that uri", async () => {
    const sent = scriptedPlayer();
    expect(await (await actions()).addToQueueAction(process.env.OWNER_UID as string, "spotify:track:t1")).toEqual({ ok: true });
    expect(sent).toHaveLength(1);
    expect(sent[0].method).toBe("POST");
    expect(sent[0].path).toBe("/me/player/queue");
    expect(new URLSearchParams(sent[0].search).get("uri")).toBe("spotify:track:t1");
  });
});
