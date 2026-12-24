// Lane 8355 (from lane 8313's red test, finding 8313-1). ef5beb9 (lane 8307, 7898-4) made the
// playlist page's cold header read name its cause: 403 the another-account sentence, 429 the
// rate-limit sentence, anything else a neutral line. The same file's <Tracks> fallback, shown when
// nothing is cached for the playlist's tracks and the track read fails, still said "Spotify
// rate-limited the request" for every status but 403, so a 500, a 404 or a network error on the
// track read was called a rate limit. <Tracks> now makes the same three-way pick.
//
// Real PlaylistDetailPage over the throwaway store (no rows for the id), real getSpotify ->
// Service -> HttpClient. GET /playlists/{id} answers 200; GET /playlists/{id}/items answers the
// status under test, or throws as a network error. <Tracks> is async under Suspense, so the test
// finds its element in the page's tree and renders it directly. The gate is mocked as the owner's
// session.
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactElement } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { spotifyCooldownMs } from "@/lib/spotify/client";

vi.mock("next/server", () => ({ after: () => {} }));
vi.mock("next/navigation", () => ({
  unstable_rethrow: () => {},
  redirect: () => {
    throw new Error("REDIRECT /login");
  },
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
}));
vi.mock("@/lib/require-user", async () => {
  const { ownerUid } = await import("./owner-store");
  return { requirePageUser: async () => ({ uid: ownerUid(), admin: true }) };
});
vi.mock("@/lib/auth", async () => {
  const { ownerUid } = await import("./owner-store");
  return { readSpotifyAccessToken: async () => ({ uid: ownerUid(), accessToken: "t" }) };
});

const FORBIDDEN =
  "This playlist belongs to another account, so Spotify won't let this app read its tracks. Sorry, the API update is bad.";
const RATE_LIMITED =
  "Couldn't load this playlist's tracks — Spotify rate-limited the request. Refresh to try again.";
const NEUTRAL = "Couldn't load this playlist's tracks right now. Refresh to try again.";

type El = ReactElement<{ load?: unknown; children?: unknown }>;
function findTracks(node: unknown): El | null {
  if (Array.isArray(node)) {
    for (const n of node) {
      const f = findTracks(n);
      if (f) return f;
    }
    return null;
  }
  if (!node || typeof node !== "object" || !("props" in node)) return null;
  const el = node as El;
  if (el.props && "load" in el.props) return el;
  return findTracks(el.props?.children);
}

// itemsStatus 0 = the track read's fetch throws (a network error).
async function render(id: string, itemsStatus: number) {
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith("/items")) {
      if (itemsStatus === 0) throw new TypeError("fetch failed");
      // Retry-After 0 keeps the 429's retries and the shared cooldown under a second.
      const headers = itemsStatus === 429 ? { "Retry-After": "0" } : undefined;
      return Response.json({ error: { status: itemsStatus, message: "x" } }, { status: itemsStatus, headers });
    }
    return Response.json({
      id,
      name: "P",
      description: "",
      owner: { id: "me", display_name: "me" },
      tracks: { total: 3 },
      images: [],
      snapshot_id: "s1",
    });
  });
  const { default: Page } = await import("@/app/(app)/playlists/[id]/page");
  const page = await Page({ params: Promise.resolve({ id }) });
  const tracks = findTracks(page);
  if (!tracks) throw new Error("no <Tracks> element in the page");
  const out = await (tracks.type as (p: unknown) => Promise<ReactElement>)(tracks.props);
  // Decode the entities renderToStaticMarkup writes for ' so the sentences compare as typed.
  const text = renderToStaticMarkup(out).replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ").trim();
  console.log(`[8355] items status=${itemsStatus} tracksText="${text}"`);
  return text;
}

// 70227: load the module graph once under its own timeout, so the first case's 15 s is not spent on the cold transform.
beforeAll(async () => {
  await import("@/app/(app)/playlists/[id]/page");
}, 120_000);

describe("8313-1: <Tracks>' fallback names the cause like the cold header read", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("a 500 on the track read shows the neutral line, not a rate limit", async () => {
    const text = await render("pl500", 500);
    expect(text).toBe(NEUTRAL);
  });

  // 70789-2 (lane 70830): fake setTimeout carries the client's three transient retries
  // (500 + 1000 + 1500 ms, client.ts:157-158) without waiting them out.
  it("a network error on the track read shows the neutral line, not a rate limit", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    const pending = render("plnet", 0);
    pending.catch(() => {});
    await vi.advanceTimersByTimeAsync(3_000);
    const text = await pending;
    expect(text).toBe(NEUTRAL);
  });

  // Rem's call 3 (Dec 23, 2026): a rate limit is the app's own pacing, never blamed on Spotify.
  it("control: a 429 on the track read answers the neutral sentence", async () => {
    const text = await render("pl429", 429);
    expect(text).not.toBe(RATE_LIMITED);
    expect(text).toBe(NEUTRAL);
    // The 429 leaves client.ts's module cooldownUntil ~250 ms ahead (client.ts:193); wait it out so a
    // case after this one, under fake setTimeout, does not owe an extra cooldown sleep (71291-1, lane 71331).
    await new Promise((r) => setTimeout(r, spotifyCooldownMs()));
  });

  it("control: a 403 on the track read shows the another-account sentence", async () => {
    const text = await render("pl403", 403);
    expect(text).toBe(FORBIDDEN);
  });
});
