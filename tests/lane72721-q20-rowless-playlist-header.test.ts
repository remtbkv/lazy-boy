// Rem's call 20 A (Dec 23, 2026; 70787-2): a playlist page opened by link with no stored row makes one
// Spotify read to show its real name and track count. Before, a row-less playlist whose tracks were
// stored (a Resume or a Subtract read, or an earlier visit by link) rendered "Playlist" over the
// stored count with no Spotify call, until a library scan purged it, which may be never. Controls: a
// failed read falls back to that render, a 404 is not-found, and a stored row makes no call.
// Harness: tests/lane71258-playlist-detail-header-gaps.test.ts's (real page, throwaway store,
// scripted fetch, the gate mocked as the owner).
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ownerStore } from "./owner-store";
import { resetStore, track } from "./adversarial/helpers";
import { copy } from "./copy-text";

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
function text(node: unknown): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(text).join("");
  if (typeof node === "object" && "props" in node) return text((node as El).props.children);
  return "";
}
const tagText = (root: unknown, tag: string) => all(root).filter((e) => e.type === tag).map((e) => text(e.props.children));

// `header`: what GET /playlists/{id} answers; every other call answers 429.
function scripted(header: { status: number; body: unknown }) {
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const path = new URL(String(input instanceof Request ? input.url : input)).pathname.replace("/v1", "");
    calls.push(path);
    if (/^\/playlists\/[^/]+$/.test(path)) return Response.json(header.body, { status: header.status });
    return Response.json({ error: { status: 429, message: "rate" } }, { status: 429, headers: { "Retry-After": "0" } });
  });
  return calls;
}
const LIVE = {
  id: "road",
  name: "Road Trip",
  description: null,
  owner: { id: "someone", display_name: "Someone" },
  images: [{ url: "https://i.scdn.co/image/road" }],
  items: { total: 57 },
  snapshot_id: "snap-live",
  public: true,
  collaborative: false,
};

const { default: Page } = await import("@/app/(app)/playlists/[id]/page");
const page = (id: string) => Page({ params: Promise.resolve({ id }) });

describe("call 20: a row-less playlist reads its header once", () => {
  beforeEach(resetStore);
  afterEach(() => vi.unstubAllGlobals());

  it("stored tracks, no row: one read, the real name and count", async () => {
    await store.storePlaylistTracks("road", [track("A"), track("B")], "snap-old");
    const calls = scripted({ status: 200, body: LIVE });
    const root = await page("road");
    expect(calls).toEqual(["/playlists/road"]);
    expect(tagText(root, "h1")[0]).toBe("Road Trip");
    expect(tagText(root, "p")[0]).toBe(copy("PD3", { n: 57 }));
  });

  it("(control) the read failing falls back to the stored render", async () => {
    await store.storePlaylistTracks("road", [track("A"), track("B")], "snap-old");
    const calls = scripted({ status: 500, body: { error: { status: 500, message: "boom" } } });
    const root = await page("road");
    expect(calls.filter((c) => c === "/playlists/road").length).toBeGreaterThanOrEqual(1);
    expect(tagText(root, "h1")[0]).toBe(copy("PD2"));
    expect(tagText(root, "p")[0]).toBe(copy("PD3", { n: 2 }));
  });

  it("(control) a deleted playlist is not-found", async () => {
    await store.storePlaylistTracks("gone", [track("A")], "snap-g");
    scripted({ status: 404, body: { error: { status: 404, message: "Not found" } } });
    await expect(page("gone")).rejects.toThrow("NOT_FOUND");
  });

  it("(control) a stored row makes no Spotify call", async () => {
    await store.storePlaylists([{ id: "mine", name: "Mine", ownerId: "me", image: null, trackCount: 3 }], "me");
    await store.storePlaylistTracks("mine", [track("A")], "snap-m");
    const calls = scripted({ status: 200, body: LIVE });
    const root = await page("mine");
    expect(calls).toEqual([]);
    expect(tagText(root, "h1")[0]).toBe("Mine");
  });
});
