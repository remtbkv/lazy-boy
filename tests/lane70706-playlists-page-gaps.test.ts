// Lane 70706 (hand-mutant pass over the Playlists pages since 70173). The Playlists page's props no
// test held at 1a22ed05, each case naming the mutant it kills:
//   G4 `<PlaylistsGrid playlists={playlists}` as `playlists.filter((p) => p.ownerId === meId)` (the
//      followed playlists vanish from the grid)
//   G5 `uniqueSongs={uniqueSongs}` as `uniqueSongs={0}`
//
// Real DraftPlaylistsPage over the throwaway store; the gate is mocked as the owner's session, as
// tests/lane70173-playlists-page.test.ts does. The page is not rendered: the test reads the props
// it hands to PlaylistsGrid.
import type { ReactElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ownerStore } from "./owner-store";
import { rawClient, resetStore } from "./adversarial/helpers";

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
const named = (root: unknown, name: string) =>
  all(root).filter((e) => typeof e.type === "function" && (e.type as { name: string }).name === name);

const { default: Page } = await import("@/app/(app)/playlists/page");
await rawClient();

describe("70706: the Playlists page hands the grid the whole library", () => {
  beforeEach(resetStore);

  it("the grid gets every stored playlist in order, followed ones too, and the unique-song count (G4, G5)", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    await store.storePlaylists(
      [
        { id: "a", name: "A", ownerId: "me", image: null, trackCount: 2 },
        { id: "f", name: "F", ownerId: "them", image: null, trackCount: 1 },
        { id: "b", name: "B", ownerId: "me", image: null, trackCount: 1 },
      ],
      "me",
    );
    // The count is a cached meta value ({n, seq}); a seq that differs from library_seq only kicks a
    // background recompute, and the render still reads n.
    await (await rawClient()).execute(
      `INSERT INTO meta (key, value) VALUES ('unique_song_count', '{"n":37,"seq":"t"}')
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    );
    const unique = await store.getUniqueSongCount();
    const grid = named(await Page(), "PlaylistsGrid")[0];
    const ids = (grid?.props.playlists as { id: string }[] | undefined)?.map((p) => p.id);
    console.log(`[70706 grid] ids=${JSON.stringify(ids)} owned=${grid?.props.owned} uniqueSongs=${grid?.props.uniqueSongs} store=${unique}`);
    expect(ids).toEqual(["a", "f", "b"]);
    expect(unique).toBe(37);
    expect(grid?.props.uniqueSongs).toBe(37);
    vi.unstubAllEnvs();
  });
});
