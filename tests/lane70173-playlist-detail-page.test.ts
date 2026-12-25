// Lane 70173 (hand-mutant pass over the page loaders). The playlist detail page's choices that no
// test held at 10067ca: which path a visit takes (cached, cold with a stored row, cold with
// nothing), what the header says on each, who may remove, the snapshot handed to the freshness
// check, and the snapshot the cold path stores. Each case names the mutant it kills.
//
// Landed by lane 70342 (finding 70173-2) after lane 70341 (70173-1) made the cold switch
// `cachedTracks.length === 0 && cachedSnapshot === null`. D8 is now written against that
// condition (`length <= 1 && cachedSnapshot === null`), which the snapshot-carrying cached visit
// cannot see, so a one-track list cached without a snapshot holds it. The unknown-id 404 case is
// the control: no mutant of the ten reaches it.
//
// Real PlaylistDetailPage over the throwaway store, real getSpotify -> Service -> HttpClient,
// a scripted fetch standing in for Spotify. The gate is mocked as the owner's session. The page
// is not rendered: the test walks the element tree it returns and reads the props it hands to
// TrackList, PlaylistTracksSync and <Tracks>, and the text of its h1 and subtitle.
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
const withProp = (root: unknown, prop: string) => all(root).filter((e) => e.props && prop in e.props);
function text(node: unknown): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(text).join("");
  if (typeof node === "object" && "props" in node) return text((node as El).props.children);
  return "";
}
const tagText = (root: unknown, tag: string) => all(root).filter((e) => e.type === tag).map((e) => text(e.props.children));

const header = (id: string, snapshot: string, total: number, owner = "them") => ({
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

/** Scripted Spotify: `headerStatus` 200 answers header(), anything else that status. */
function spotify(id: string, opts: { headerStatus?: number; snapshot?: string; ids?: string[] } = {}) {
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    calls.push(url.replace("https://api.spotify.com/v1", ""));
    if (url.includes(`/playlists/${id}/items`)) return Response.json(items(opts.ids ?? ["A", "B"]));
    if (url.endsWith(`/playlists/${id}`)) {
      const s = opts.headerStatus ?? 200;
      if (s !== 200) return Response.json({ error: { status: s, message: "x" } }, { status: s });
      return Response.json(header(id, opts.snapshot ?? "live-snap", (opts.ids ?? ["A", "B"]).length));
    }
    return Response.json({ error: { status: 404, message: "unscripted" } }, { status: 404 });
  });
  return calls;
}

async function page(id: string) {
  const { default: Page } = await import("@/app/(app)/playlists/[id]/page");
  return Page({ params: Promise.resolve({ id }) });
}

describe("70173: the playlist detail page's paths and header", () => {
  beforeEach(resetStore);
  afterEach(() => vi.unstubAllGlobals());

  it("cached visit: no Spotify call, the stored header, remove allowed on my playlist, the stored snapshot to the check (D6, D8, D9, D13)", async () => {
    await store.storePlaylists([{ id: "mine", name: "Mine", ownerId: "me", image: null, trackCount: 1 }], "me");
    await store.storePlaylistTracks("mine", [track("A")], "snap-1");
    const calls = spotify("mine");
    const root = await page("mine");
    const list = withProp(root, "canRemove").find((e) => "tracks" in e.props);
    const sync = withProp(root, "snapshot")[0];
    const subtitle = tagText(root, "p")[0];
    console.log(`[70173 cached] calls=${JSON.stringify(calls)} canRemove=${list?.props.canRemove} snapshot=${sync?.props.snapshot} subtitle="${subtitle}"`);
    expect(calls).toEqual([]);
    expect(list?.props.canRemove).toBe(true);
    expect(sync?.props.snapshot).toBe("snap-1");
    // The count and the length are two lines since Dec 22 (Rem: the length on its own line, no dot).
    expect(subtitle).toBe(copy("PD3", { n: 1 }));
    expect(tagText(root, "p")[1]).toBe(copy("SH52", { m: 3 }));
  });

  it("one track cached with no snapshot: still the cached path, no Spotify call (D8 at main's condition)", async () => {
    await store.storePlaylists([{ id: "one", name: "One", ownerId: "me", image: null, trackCount: 1 }], "me");
    await store.storePlaylistTracks("one", [track("A")]);
    const calls = spotify("one");
    const root = await page("one");
    const list = withProp(root, "canRemove").find((e) => "tracks" in e.props);
    const cold = withProp(root, "load");
    console.log(`[70173 one-no-snapshot] snapshot=${await store.getPlaylistSnapshot("one")} cold=${cold.length > 0} calls=${JSON.stringify(calls)}`);
    expect(await store.getPlaylistSnapshot("one")).toBeNull();
    expect(cold).toEqual([]);
    expect((list?.props.tracks as unknown[] | undefined)?.length).toBe(1);
    expect(calls).toEqual([]);
  });

  it("control: an unknown id whose header read answers 404 calls notFound", async () => {
    const calls = spotify("gone", { headerStatus: 404 });
    await expect(page("gone")).rejects.toThrow("NOT_FOUND");
    expect(calls).toEqual(["/playlists/gone"]);
  });

  it("cached visit, someone else's playlist: no remove (D6, D13 control); the owner id is no longer shown (Rem, Dec 22)", async () => {
    await store.storePlaylists([{ id: "fol", name: "Fol", ownerId: "them", image: null, trackCount: 2 }], "me");
    await store.storePlaylistTracks("fol", [track("A"), track("B")], "snap-2");
    spotify("fol");
    const root = await page("fol");
    const list = withProp(root, "canRemove").find((e) => "tracks" in e.props);
    expect(list?.props.canRemove).toBe(false);
    expect(tagText(root, "p").slice(0, 2)).toEqual([copy("PD3", { n: 2 }), copy("SH52", { m: 7 })]);
  });

  it("tracks cached with no stored row and no me id: nobody owns it, so no remove (D5)", async () => {
    await store.storePlaylistTracks("orphan", [track("A")], "snap-3");
    const calls = spotify("orphan");
    const root = await page("orphan");
    const list = withProp(root, "canRemove").find((e) => "tracks" in e.props);
    console.log(`[70173 orphan] meId=${await store.getMeId()} calls=${JSON.stringify(calls)} canRemove=${list?.props.canRemove}`);
    expect(await store.getMeId()).toBeNull();
    expect(list?.props.canRemove).toBe(false);
  });

  it("stored row, no tracks, header read fails: the stored header still renders over the tracks' fallback (D1, D7, D14)", async () => {
    await store.storePlaylists([{ id: "fol", name: "Followed", ownerId: "them", image: null, trackCount: 7 }], "me");
    const calls = spotify("fol", { headerStatus: 500 });
    const root = await page("fol");
    const h1 = tagText(root, "h1")[0];
    const subtitle = tagText(root, "p")[0];
    const cold = withProp(root, "load")[0];
    console.log(`[70173 stored-cold] h1="${h1}" subtitle="${subtitle}" coldTracks=${!!cold} calls=${JSON.stringify(calls)}`);
    expect(h1).toBe("Followed");
    expect(subtitle).toBe(copy("PD3", { n: 7 }));
    expect(cold).toBeTruthy();
    const done = await (cold.props.load as Promise<{ tracks: unknown; status: number }>);
    expect(done.status).toBe(500);
  });

  it("nothing stored: the cold path stores the tracks under the live header's snapshot before <Tracks> renders (D10, D11)", async () => {
    const calls = spotify("new", { snapshot: "live-9", ids: ["A", "B", "C"] });
    const root = await page("new");
    const cold = withProp(root, "load")[0];
    const done = await (cold.props.load as Promise<{ tracks: unknown[] | null; status: number }>);
    const stored = (await store.getPlaylistTracks("new")).map((t) => t.id);
    const snap = await store.getPlaylistSnapshot("new");
    console.log(`[70173 nothing-stored] calls=${JSON.stringify(calls)} loaded=${done.tracks?.length} stored=${JSON.stringify(stored)} snapshot=${snap} subtitle="${tagText(root, "p")[0]}"`);
    expect(stored).toEqual(["A", "B", "C"]);
    expect(snap).toBe("live-9");
    expect(tagText(root, "p")[0]).toBe(copy("PD3", { n: 3 }));
  });
});
