// Lane 70173 (hand-mutant pass over the page loaders). The playlists page's derived props
// no test held at 10067ca: the owned count PlaylistsGrid shows and the sync stamp PlaylistsSync
// decides a cold-start scan from (null reads as an empty store, playlists-sync.tsx). The case
// names the mutants it kills.
//
// Real DraftPlaylistsPage over the throwaway store; the gate is mocked as the owner's session.
// The page is not rendered: the test reads the props it hands to its children.
// Landed by lane 70336 (finding 70173-3).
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

// Lane 70468 (finding 70421-1): imported once here, after the mocks, so the first case no longer
// pays the page graph's cold transform inside its 15 s. The store's first open (rawClient
// provisions the throwaway file's schema and the log tables) runs here too: inside the first
// beforeEach it went past the 10 s hook timeout at load 57.
const { default: Page } = await import("@/app/(app)/playlists/page");
await rawClient();
async function page() {
  return Page();
}

describe("70173: the playlists page's derived props", () => {
  beforeEach(resetStore);

  it("owned counts the stored playlists whose owner is me, and the sync stamp is passed through (P1, P2, P4)", async () => {
    await store.storePlaylists(
      [
        { id: "a", name: "A", ownerId: "me", image: null, trackCount: 1 },
        { id: "b", name: "B", ownerId: "me", image: null, trackCount: 1 },
        { id: "c", name: "C", ownerId: "them", image: null, trackCount: 1 },
      ],
      "me",
    );
    // The kick reads library_synced_at, as its server gate does (lane 71812, 71740 A6).
    await store.setLibrarySyncedAt();
    const stamp = await store.getLibrarySyncedAt();
    const root = await page();
    const grid = named(root, "PlaylistsGrid")[0];
    const sync = named(root, "PlaylistsSync")[0];
    console.log(`[70173 playlists] owned=${grid?.props.owned} syncedAt=${sync?.props.syncedAt} stamp=${stamp}`);
    expect(stamp).not.toBeNull();
    expect(grid?.props.owned).toBe(2);
    expect(sync?.props.syncedAt).toBe(stamp);
  });
});
