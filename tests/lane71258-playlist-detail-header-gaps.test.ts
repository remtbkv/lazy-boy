// Lane 71258 (hand-mutant pass over the playlists pages since 81c24aa9). The detail page's
// header fallbacks and the cold header's track guard, which no test held at 52db09dc:
//   D3  :50 `!cached && cachedTracks.length === 0 && cachedSnapshot === null` without the
//       `cachedTracks.length === 0 &&` half: tracks cached with no row and no snapshot (what
//       playlistTracksCached and resumePlaylistAction store, actions.ts:310 and :677) read
//       Spotify's header on render, against "Only when we have nothing cached at all ... do we
//       have to ask Spotify" (:48).
//   D5  :90 `cached?.name ?? "Playlist"` as `?? ""`: 1979eacb's empty playlist stored under its
//       snapshot with no library row renders a blank title, and so does any row-less playlist
//       with cached tracks. The first case pins 1979eacb's render as landed; QUEUE 70787-2 (Rem's
//       call) may revert :50 for row-less playlists, and then that case's `calls` changes with it.
//   D6  :93 `cached?.trackCount ?? cachedTracks.length` as `?? 0`: a playlist with cached tracks
//       and no row says "0 tracks" over its list.
//   D10 :91 `cached?.image ?? null` as `null`: every stored cover is dropped from the header.
//
// Real PlaylistDetailPage over the throwaway store, scripted fetch (every Spotify answer a 429),
// the gate mocked as the owner, as tests/lane70706-empty-unlisted-playlist-header-every-visit.test.ts.
// Landed by lane 71319 for QUEUE finding 71258-1.
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spotifyCooldownMs } from "@/lib/spotify";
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
const withProp = (root: unknown, prop: string) => all(root).filter((e) => e.props && prop in e.props);
function text(node: unknown): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(text).join("");
  if (typeof node === "object" && "props" in node) return text((node as El).props.children);
  return "";
}
const tagText = (root: unknown, tag: string) => all(root).filter((e) => e.type === tag).map((e) => text(e.props.children));

function rateLimited() {
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    calls.push(String(input instanceof Request ? input.url : input).replace("https://api.spotify.com/v1", ""));
    return Response.json({ error: { status: 429, message: "rate" } }, { status: 429, headers: { "Retry-After": "0" } });
  });
  return calls;
}

const { default: Page } = await import("@/app/(app)/playlists/[id]/page");
const page = (id: string) => Page({ params: Promise.resolve({ id }) });

describe("71258: the detail page's header fallbacks", () => {
  // Review of lane 72721, item 5: the page makes no header read while the shared cooldown is open,
  // and the 429 a case answers opens it for 250 ms, so each case starts after it has closed.
  beforeEach(async () => {
    await resetStore();
    while (spotifyCooldownMs() > 0) await new Promise((r) => setTimeout(r, 50));
  });
  afterEach(() => vi.unstubAllGlobals());

  it("1979eacb's empty playlist under its snapshot with no row: titled Playlist, 0 tracks, no cover (D5)", async () => {
    await store.storePlaylistTracks("url", [], "snap-u");
    const calls = rateLimited();
    const root = await page("url");
    const thumb = withProp(root, "priority")[0];
    const h1 = tagText(root, "h1")[0];
    const subtitle = tagText(root, "p")[0];
    console.log(`[71258 D5] calls=${JSON.stringify(calls)} h1="${h1}" subtitle="${subtitle}" thumb=${thumb?.props.name}/${thumb?.props.src}`);
    // Rem's call 20 A (Dec 23, 2026; 70787-2): no stored row, so one header read (until the review
    // of lane 72721 the client resent it on each 429; now it is sent once); the render falls back to the store when it fails.
    expect([...new Set(calls)]).toEqual(["/playlists/url"]);
    expect(h1).toBe(copy("PD2"));
    expect(thumb?.props.name).toBe(copy("PD2"));
    expect(thumb?.props.src).toBeNull();
    expect(subtitle).toBe(copy("PD3", { n: 0 }));
  });

  it("tracks cached with no row and no snapshot (a resume or preview read): a failed header read, titled Playlist, the cached count (D3, D5, D6)", async () => {
    await store.storePlaylistTracks("seen", [track("A"), track("B")]);
    const calls = rateLimited();
    const root = await page("seen");
    const subtitle = tagText(root, "p")[0];
    console.log(`[71258 D3/D6] snapshot=${await store.getPlaylistSnapshot("seen")} calls=${JSON.stringify(calls)} subtitle="${subtitle}" text="${text(root).slice(0, 120)}"`);
    expect(await store.getPlaylistSnapshot("seen")).toBeNull();
    // Rem's call 20 A (Dec 23, 2026; 70787-2): no stored row, so one header read (until the review
    // of lane 72721 the client resent it on each 429; now it is sent once); the render falls back to the store when it fails.
    expect([...new Set(calls)]).toEqual(["/playlists/seen"]);
    expect(text(root)).not.toMatch(/rate-limited/);
    expect(tagText(root, "h1")[0]).toBe(copy("PD2"));
    expect(subtitle).toBe(copy("PD3", { n: 2 }));
  });

  it("a stored row's cover reaches the header thumb (D10)", async () => {
    await store.storePlaylists([{ id: "art", name: "Art", ownerId: "me", image: "https://i.scdn.co/image/cover-1", trackCount: 1 }], "me");
    await store.storePlaylistTracks("art", [track("A")], "snap-a");
    const calls = rateLimited();
    const root = await page("art");
    const thumb = withProp(root, "priority")[0];
    console.log(`[71258 D10] calls=${JSON.stringify(calls)} thumb=${thumb?.props.name}/${thumb?.props.src}`);
    expect(calls).toEqual([]);
    expect(thumb?.props.name).toBe("Art");
    expect(thumb?.props.src).toBe("https://i.scdn.co/image/cover-1");
  });
});
