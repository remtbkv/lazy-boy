// Lane 70706 (hand-mutant pass over the Playlists pages since 70173). The detail page's choices no
// test held at 1a22ed05, each case naming the mutant it kills:
//   D10 <Tracks canRemove={isMine}> as `canRemove={true}` (the cold path's remove on someone else's list)
//   D11 `loadColdTracks(store, id, coldLive)` as `(store, id, undefined)` (a second header read)
//   D12 the cold store `if (tracks)` as `if (tracks?.length)` (an empty playlist never cached, 70173-1 again)
//   D13 `isMine = !!meId && ownerId === meId` as `!!meId && (ownerId === meId || !ownerId)`
//
// Real PlaylistDetailPage over the throwaway store, real getSpotify -> Service -> HttpClient, a
// scripted fetch standing in for Spotify, as tests/lane70173-playlist-detail-page.test.ts does. The
// gate is mocked as the owner's session. The page is not rendered: the test walks the element tree
// it returns and reads the props it hands to TrackList and <Tracks>.
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ownerStore } from "./owner-store";
import { resetStore, track } from "./adversarial/helpers";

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

const header = (id: string, snapshot: string, total: number, owner: string) => ({
  id,
  name: `Live ${id}`,
  description: "",
  owner: { id: owner, display_name: owner },
  tracks: { total },
  images: [],
  snapshot_id: snapshot,
});
const items = (ids: string[]) => ({
  items: ids.map((id) => ({
    added_at: "2026-12-01T00:00:00Z",
    item: { id, name: `Song ${id}`, uri: `spotify:track:${id}`, type: "track", artists: [{ name: "A" }], album: { name: "Al", images: [] }, duration_ms: 200_000 },
  })),
  next: null,
  total: ids.length,
});

function spotify(id: string, opts: { snapshot?: string; ids?: string[]; owner?: string } = {}) {
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    calls.push(url.replace("https://api.spotify.com/v1", ""));
    const ids = opts.ids ?? ["A", "B"];
    if (url.includes(`/playlists/${id}/items`)) return Response.json(items(ids));
    if (url.endsWith(`/playlists/${id}`)) return Response.json(header(id, opts.snapshot ?? "live-snap", ids.length, opts.owner ?? "them"));
    return Response.json({ error: { status: 404, message: "unscripted" } }, { status: 404 });
  });
  return calls;
}

const { default: Page } = await import("@/app/(app)/playlists/[id]/page");
const page = (id: string) => Page({ params: Promise.resolve({ id }) });

describe("70706: the playlist detail page's cold path and remove gate", () => {
  beforeEach(resetStore);
  afterEach(() => vi.unstubAllGlobals());

  it("a never-cached EMPTY playlist in the library: the first visit stores [] under its snapshot, the second is served from the store (D12)", async () => {
    await store.storePlaylists([{ id: "empty", name: "Empty", ownerId: "them", image: null, trackCount: 0 }], "me");
    const first = spotify("empty", { snapshot: "e-1", ids: [], owner: "me" });
    const root1 = await page("empty");
    const cold = withProp(root1, "load")[0];
    const done = await (cold.props.load as Promise<{ tracks: unknown[] | null; status: number }>);
    const snap = await store.getPlaylistSnapshot("empty");
    const second = spotify("empty", { snapshot: "e-1", ids: [], owner: "me" });
    const root2 = await page("empty");
    console.log(`[70706 D12] first=${JSON.stringify(first)} loaded=${done.tracks?.length} snapshot=${snap} secondCold=${withProp(root2, "load").length > 0} second=${JSON.stringify(second)}`);
    expect(done.tracks).toEqual([]);
    expect(snap).toBe("e-1");
    expect(withProp(root2, "load")).toEqual([]);
    expect(second).toEqual([]);
  });

  it("cold path on a followed playlist someone else owns: <Tracks> gets no remove (D10)", async () => {
    await store.storePlaylists([{ id: "fol", name: "Followed", ownerId: "them", image: null, trackCount: 2 }], "me");
    spotify("fol");
    const root = await page("fol");
    const cold = withProp(root, "load")[0];
    console.log(`[70706 D10] cold=${!!cold} canRemove=${cold?.props.canRemove}`);
    expect(cold).toBeTruthy();
    expect(cold.props.canRemove).toBe(false);
  });

  it("control: cold path on my own playlist: <Tracks> may remove", async () => {
    await store.storePlaylists([{ id: "mine", name: "Mine", ownerId: "me", image: null, trackCount: 2 }], "me");
    spotify("mine", { owner: "me" });
    const root = await page("mine");
    const cold = withProp(root, "load")[0];
    expect(cold.props.canRemove).toBe(true);
  });

  it("nothing stored: one header read and one items read, the cold header reused for the snapshot (D11)", async () => {
    const calls = spotify("new", { snapshot: "live-9", ids: ["A"] });
    const root = await page("new");
    await (withProp(root, "load")[0].props.load as Promise<unknown>);
    console.log(`[70706 D11] calls=${JSON.stringify(calls)} snapshot=${await store.getPlaylistSnapshot("new")}`);
    expect(calls).toEqual(["/playlists/new", "/playlists/new/items?limit=100"]);
    expect(await store.getPlaylistSnapshot("new")).toBe("live-9");
  });

  it("tracks cached with no stored row while my id is known: no owner, so no remove (D13)", async () => {
    await store.storePlaylists([{ id: "other", name: "Other", ownerId: "me", image: null, trackCount: 0 }], "me");
    await store.storePlaylistTracks("loose", [track("A")], "snap-l");
    const calls = spotify("loose");
    const root = await page("loose");
    const list = withProp(root, "canRemove").find((e) => "tracks" in e.props);
    console.log(`[70706 D13] meId=${await store.getMeId()} calls=${JSON.stringify(calls)} canRemove=${list?.props.canRemove} subtitle="${tagText(root, "p")[0]}"`);
    expect(await store.getMeId()).toBe("me");
    expect(list?.props.canRemove).toBe(false);
  });
});
