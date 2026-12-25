// Lane 70173, finding 70173-1. The playlist detail page takes its cold path whenever no tracks
// are cached (playlists/[id]/page.tsx `cachedTracks.length === 0 ? loadColdTracks(...)`), so an
// EMPTY playlist whose empty list is already cached (storePlaylistTracks wrote its snapshot,
// db.ts plsnap:<id>, "the Spotify snapshot_id of the cached tracks, if known") is read live from
// Spotify on every visit: a skeleton, a header read and an items read each time, and, while
// Spotify rate-limits, "Couldn't load this playlist's tracks — Spotify rate-limited the request"
// in place of the empty list the store already holds. The page's own comments say the cold path
// is for "nothing cached at all" / "First ever visit (cold cache)".
//
// Real PlaylistDetailPage over the throwaway store, real getSpotify -> Service -> HttpClient,
// scripted fetch (every Spotify answer is a 429 with Retry-After 0, so any live call shows).
// The gate is mocked as the owner's session. Control: a playlist with no cached snapshot still
// goes cold.
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ownerStore } from "./owner-store";
import { resetStore, sleep } from "./adversarial/helpers";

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

function rateLimitedSpotify() {
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    calls.push(String(input instanceof Request ? input.url : input).replace("https://api.spotify.com/v1", ""));
    return Response.json({ error: { status: 429, message: "rate" } }, { status: 429, headers: { "Retry-After": "0" } });
  });
  return calls;
}

async function visit(id: string) {
  const calls = rateLimitedSpotify();
  const { default: Page } = await import("@/app/(app)/playlists/[id]/page");
  const root = await Page({ params: Promise.resolve({ id }) });
  const cold = withProp(root, "load")[0];
  const status = cold ? (await (cold.props.load as Promise<{ status: number }>)).status : null;
  await sleep(50);
  const sync = withProp(root, "snapshot")[0];
  return { calls, cold: !!cold, status, syncSnapshot: sync?.props.snapshot ?? null };
}

describe("70173-1: a playlist whose empty list is cached is not read live on every visit", () => {
  beforeEach(resetStore);
  afterEach(() => vi.unstubAllGlobals());

  it("known-empty playlist: served from the store, no Spotify call, the snapshot handed to the freshness check", async () => {
    await store.storePlaylists([{ id: "empty", name: "New playlist", ownerId: "me", image: null, trackCount: 0 }], "me");
    await store.storePlaylistTracks("empty", [], "snap-empty");
    const r = await visit("empty");
    console.log(`[70173-1 known-empty] snapshot=${await store.getPlaylistSnapshot("empty")} cold=${r.cold} status=${r.status} calls=${JSON.stringify(r.calls)} syncSnapshot=${r.syncSnapshot}`);
    expect(await store.getPlaylistSnapshot("empty")).toBe("snap-empty");
    expect(r.calls).toEqual([]);
    expect(r.cold).toBe(false);
    expect(r.syncSnapshot).toBe("snap-empty");
  });

  it("control: a stored row whose tracks were never cached (no snapshot) still goes cold", async () => {
    await store.storePlaylists([{ id: "fol", name: "Followed", ownerId: "them", image: null, trackCount: 3 }], "me");
    const r = await visit("fol");
    console.log(`[70173-1 never-cached] cold=${r.cold} status=${r.status} calls=${JSON.stringify(r.calls)}`);
    expect(r.cold).toBe(true);
    expect(r.status).toBe(429);
    expect(r.calls.length).toBeGreaterThan(0);
  });
});
