// Lane 8307 (from lane 7898's red test, finding 7898-4). The playlist detail page's cold path
// (nothing cached for the id) reads the header from Spotify; its catch answered every error but a
// 404 with "Couldn't load this playlist right now — Spotify rate-limited the request."
// (playlists/[id]/page.tsx). A 403 (another account's playlist in development mode, which the
// same file's <Tracks> already names) or a 5xx is not a rate limit, and "Refresh to try again"
// cannot help a 403. The test renders the real page to markup.
//
// Real PlaylistDetailPage over the throwaway store (no rows for the id), real getSpotify ->
// Service -> HttpClient; Spotify's GET /playlists/{id} answers 403, 500, 429 or 404. The gate is
// mocked as the owner's session.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { copy, ESCAPED, unescape } from "./copy-text";

vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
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
  copy("ER9");
const RATE_LIMITED =
  "Couldn't load this playlist right now — Spotify rate-limited the request. Refresh to try again.";
const NEUTRAL = copy("PD4");

async function render(status: number) {
  let calls = 0;
  vi.stubGlobal("fetch", async () => {
    calls++;
    // Retry-After 0 keeps the 429's retries and the shared cooldown under a second.
    const headers = status === 429 ? { "Retry-After": "0" } : undefined;
    return Response.json({ error: { status, message: "x" } }, { status, headers });
  });
  const { default: Page } = await import("@/app/(app)/playlists/[id]/page");
  const el = await Page({ params: Promise.resolve({ id: "theirplaylist" }) });
  const html = renderToStaticMarkup(el);
  // Decode the entities renderToStaticMarkup writes for ' so the sentences compare as typed.
  const text = html.replace(/<[^>]+>/g, " ").replace(ESCAPED, unescape).replace(/\s+/g, " ");
  console.log(`[8307] status=${status} spotifyCalls=${calls} text="${text.trim()}"`);
  return { text, calls };
}

// 70227: load the module graph once under its own timeout, so the first case's 15 s is not spent on the cold transform.
beforeAll(async () => {
  await import("@/app/(app)/playlists/[id]/page");
}, 120_000);

describe("7898-4: the playlist page's cold-path error names the real cause", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("a 403 shows <Tracks>' another-account sentence, not a rate limit", async () => {
    const { text } = await render(403);
    expect(text).toContain(FORBIDDEN);
    expect(text).not.toMatch(/rate-limited/);
  });

  it("a 500 shows the neutral line", async () => {
    const { text } = await render(500);
    expect(text).toContain(NEUTRAL);
    expect(text).not.toMatch(/rate-limited|another account/);
  });

  it("a 404 still calls notFound", async () => {
    await expect(render(404)).rejects.toThrow("NOT_FOUND");
  });

  // Last: the 429 opens client.ts's shared cooldown, inside which the page makes no header read
  // (review of lane 72721, item 5), so a case after it would not reach Spotify.
  // Rem's call 3 (Dec 23, 2026): a rate limit is the app's own pacing, never blamed on Spotify.
  it("a 429 answers the neutral sentence, not the old rate-limit one", async () => {
    const { text } = await render(429);
    expect(text).toContain(NEUTRAL);
    expect(text).not.toContain(RATE_LIMITED);
  });
});
