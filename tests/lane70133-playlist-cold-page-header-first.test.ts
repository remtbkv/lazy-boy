// Lane 70133 (from lane 70116's red test, finding 70116-4). The playlist detail page's cold path,
// when the playlist row is stored but its tracks are not (every followed playlist's first visit:
// the library sync caches owned ones only), read the header and the tracks in parallel
// (playlists/[id]/page.tsx loadColdTracks, `Promise.all([sp.playlist(id), sp.playlistTracks(id)])`)
// and stored the tracks under the header's snapshot_id. When the playlist changed after Spotify
// answered the items page and before it answered the header, the store held the OLD tracks under
// the NEW snapshot, and every later freshness check (the tracks route compares snapshots, the
// library sync skips matching ones) said unchanged. loadColdTracks now reads the header first and
// the tracks after, as the tracks route does: a change mid-read leaves an older snapshot, which the
// next check re-fetches.
//
// Control: the same cold visit with no edit stores the tracks under the header's snapshot, so the
// next freshness check answers unchanged without re-paging, and the cold path still makes one
// header call and one items call.
//
// Real page and route over the throwaway store, real Service/HttpClient, scripted fetch. The header
// answers 20 ms late (the items page answers at once); in the edit case the followed playlist's
// owner adds song B the instant the first items page is served.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pageUserHeader } from "@/lib/user-storage";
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
  return {
    requirePageUser: async () => ({ uid: ownerUid(), admin: true }),
    requireRouteUser: async () => ({ uid: ownerUid(), admin: true }),
  };
});
vi.mock("@/lib/auth", async () => {
  const { ownerUid } = await import("./owner-store");
  return {
    readSpotifyAccessToken: async () => ({ uid: ownerUid(), accessToken: "t" }),
    spotifyAccessTokenFor: async () => ({ uid: ownerUid(), accessToken: "t" }),
  };
});

const store = ownerStore();

const rawTrack = (id: string) => ({
  id,
  name: `Song ${id}`,
  uri: `spotify:track:${id}`,
  type: "track",
  artists: [{ name: `Artist ${id}` }],
  album: { name: `Album ${id}`, images: [] },
  duration_ms: 200_000,
});

/** Scripted Spotify for the followed playlist "fol". `editOnItems`: B is added once the first items page is served. */
function spotify(editOnItems: boolean) {
  const versions = [
    { snapshot: "s1", ids: ["A"] },
    { snapshot: "s2", ids: ["A", "B"] },
  ];
  let v = 0;
  let firstItems = true;
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    calls.push(url.replace("https://api.spotify.com/v1", ""));
    if (url.includes("/playlists/fol/items")) {
      const cur = versions[v];
      if (firstItems) {
        firstItems = false;
        if (editOnItems) v = 1;
      }
      return Response.json({
        items: cur.ids.map((id) => ({ added_at: "2026-12-01T00:00:00Z", item: rawTrack(id) })),
        next: null,
        total: cur.ids.length,
      });
    }
    if (url.endsWith("/playlists/fol")) {
      await sleep(20); // the header answers late; it reports the version live when it answers
      const cur = versions[v];
      return Response.json({
        id: "fol",
        name: "Followed",
        owner: { id: "them", display_name: "them" },
        images: [],
        tracks: { total: cur.ids.length },
        snapshot_id: cur.snapshot,
        public: true,
        collaborative: false,
        description: "",
      });
    }
    return Response.json({ error: { status: 404, message: "unscripted" } }, { status: 404 });
  });
  return { calls, live: () => versions[v] };
}

/** First visit (row stored, no tracks), then the next visit's freshness check with the stored snapshot. */
async function coldVisitThenCheck(sp: ReturnType<typeof spotify>) {
  await store.storePlaylists([{ id: "fol", name: "Followed", ownerId: "them", image: null, trackCount: 1 }], "me");
  const { default: Page } = await import("@/app/(app)/playlists/[id]/page");
  await Page({ params: Promise.resolve({ id: "fol" }) });
  for (let i = 0; i < 80 && (await store.getPlaylistTracks("fol")).length === 0; i++) await sleep(25);
  const storedSnap = await store.getPlaylistSnapshot("fol");
  const coldCalls = [...sp.calls];

  const { POST } = await import("@/app/api/playlists/[id]/tracks/route");
  const res = await POST(
    new Request("http://127.0.0.1:3000/api/playlists/fol/tracks", {
      method: "POST", headers: pageUserHeader(process.env.OWNER_UID as string),
      body: JSON.stringify({ snapshot: storedSnap }),
    }),
    { params: Promise.resolve({ id: "fol" }) },
  );
  const check = await res.json();
  const cached = (await store.getPlaylistTracks("fol")).map((t) => t.id);
  return { storedSnap, coldCalls, check, cached };
}

describe("70116-4: the cold page reads the header before the tracks", () => {
  beforeEach(resetStore);
  afterEach(() => vi.unstubAllGlobals());

  it("a change while the cold path reads is caught by the next freshness check", async () => {
    const sp = spotify(true);
    const r = await coldVisitThenCheck(sp);
    console.log(
      `[70133 edit] stored snapshot=${r.storedSnap} cold calls=${JSON.stringify(r.coldCalls)} freshness check=${JSON.stringify(r.check)} cached=${JSON.stringify(r.cached)} spotify now=${JSON.stringify(sp.live())}`,
    );
    expect(r.cached).toEqual(sp.live().ids);
  });

  it("control: with no edit the cold path stores the header's snapshot and the next check does not re-page", async () => {
    const sp = spotify(false);
    const r = await coldVisitThenCheck(sp);
    console.log(
      `[70133 control] stored snapshot=${r.storedSnap} cold calls=${JSON.stringify(r.coldCalls)} freshness check=${JSON.stringify(r.check)} cached=${JSON.stringify(r.cached)}`,
    );
    expect(r.storedSnap).toBe("s1");
    expect(r.cached).toEqual(["A"]);
    expect(r.check).toEqual({ ok: true, changed: false });
    expect([...r.coldCalls].sort()).toEqual(["/playlists/fol", "/playlists/fol/items?limit=100"]);
  });
});
