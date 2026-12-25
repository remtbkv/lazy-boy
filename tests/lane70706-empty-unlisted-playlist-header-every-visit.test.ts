// Lane 70706, defect (red at 1a22ed05). 64f0a47d (70173-1) made the detail page's cold TRACK path
// need no tracks AND no snapshot ("an empty playlist's [] stored with its snapshot is cached"), but
// left the cold HEADER read at `if (!cached && cachedTracks.length === 0)` (playlists/[id]/page.tsx:50).
// A playlist with no `playlists` row (opened by URL, not in the library) whose empty list the cold
// path stored under its snapshot therefore reads Spotify's header on render on every later visit,
// against the page's own rules: "Render entirely from the local store — no Spotify call on the
// critical path. A live call here (even the single "get header" one) blocks the whole page for the
// full Retry-After window" (:32-34) and "Only when we have nothing cached at all ... do we have to
// ask Spotify" (:48). While Spotify rate-limits, the page shows "Couldn't load this playlist right
// now — Spotify rate-limited the request" in place of the empty list the store holds.
//
// Real PlaylistDetailPage over the throwaway store, real getSpotify -> Service -> HttpClient,
// scripted fetch (every Spotify answer a 429 with Retry-After 0), as
// tests/lane70173-empty-playlist-cold-every-visit.test.ts does. The gate is mocked as the owner.
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ownerStore } from "./owner-store";
import { resetStore } from "./adversarial/helpers";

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

const store = ownerStore();

type El = ReactElement<Record<string, unknown> & { children?: unknown }>;
function all(node: unknown, out: El[] = []): El[] {
  if (Array.isArray(node)) {
    for (const n of node) all(n, out);
    return out;
  }
  if (!node || typeof node !== "object" || !("props" in node)) return out;
  const el = node as El;
  out.push(el);
  all(el.props?.children, out);
  return out;
}
const withProp = (root: unknown, prop: string) => all(root).filter((e) => e.props && prop in e.props);
function text(node: unknown): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(text).join("");
  if (typeof node === "object" && "props" in node) return text((node as El).props.children);
  return "";
}

const { default: Page } = await import("@/app/(app)/playlists/[id]/page");

describe("70706: an empty playlist cached under its snapshot with no library row renders from the store", () => {
  beforeEach(resetStore);
  afterEach(() => vi.unstubAllGlobals());

  it("one failed header read on render (call 20), the empty list and its snapshot handed to the freshness check", async () => {
    await store.storePlaylistTracks("url", [], "snap-u");
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      calls.push(String(input instanceof Request ? input.url : input).replace("https://api.spotify.com/v1", ""));
      return Response.json({ error: { status: 429, message: "rate" } }, { status: 429, headers: { "Retry-After": "0" } });
    });
    const root = await Page({ params: Promise.resolve({ id: "url" }) });
    const sync = withProp(root, "snapshot")[0];
    console.log(`[70706 unlisted-empty] snapshot=${await store.getPlaylistSnapshot("url")} calls=${JSON.stringify(calls)} text="${text(root).slice(0, 140)}" syncSnapshot=${sync?.props.snapshot}`);
    expect(await store.getPlaylistSnapshot("url")).toBe("snap-u");
    // Rem's call 20 A (Dec 23, 2026; 70787-2): no stored row, so one header read (the client resends
    // it on each 429); the render falls back to the store when it fails.
    expect([...new Set(calls)]).toEqual(["/playlists/url"]);
    expect(text(root)).not.toMatch(/rate-limited/);
    expect(sync?.props.snapshot).toBe("snap-u");
  });
});
