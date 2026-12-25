// Lane 70204 (from lane 70155's red test, findings 70155-3, 70155-4 and 70155-5).
//
// 70155-3: after a changed playlist re-paged, the tracks route answered without the snapshot it
// stored, router.refresh() re-rendered the detail page with that snapshot, the cooldown key
// (`${playlistId}:${snapshot}`) was new, and the component POSTed again: a second Spotify header
// read to answer changed:false. The route now answers with the snapshot it stored and the
// component stamps that key before refreshing, so a changed playlist costs one header read.
//
// 70155-4: under React StrictMode's development double effect (mount, cleanup, mount), the first
// run sent the only request and its cleanup cleared its `mounted` flag, so a changed playlist never
// refreshed the view in `next dev`. Every run now joins the in-flight request for its key, and the
// run still mounted when the answer lands refreshes. Control: a view unmounted before the answer
// never refreshes.
//
// 70155-5: GOTCHAS and the component's header said the page renders PlaylistTracksSync only on a
// snapshot mismatch; the page renders it on every visit with a cached track list, and each costs
// the route's one header read.
//
// Component: called as a function with React's hooks stubbed (lane 70155's and lane 7943's style);
// real playlist-tracks-sync.tsx and lib/user-storage.ts, stubbed fetch (modeling the route), router
// and uid. Route: the real route over the throwaway store, real Service/HttpClient, scripted fetch.
import fs from "node:fs";
import { pageUserHeader } from "@/lib/user-storage";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ownerStore } from "./owner-store";
import { resetStore } from "./adversarial/helpers";

const state = vi.hoisted(() => ({
  strict: false,
  cleanups: [] as (() => void)[],
  posts: [] as string[],
  refreshes: 0,
  stored: "s1",
  onRefresh: null as null | (() => void),
}));

vi.mock("react", async (orig) => {
  const real = await orig<typeof import("react")>();
  return {
    ...real,
    useEffect: (fn: () => void | (() => void)) => {
      let cleanup = fn();
      if (state.strict) {
        // React StrictMode in development: mount, simulated unmount, mount again.
        if (typeof cleanup === "function") cleanup();
        cleanup = fn();
      }
      if (typeof cleanup === "function") state.cleanups.push(cleanup);
    },
  };
});
vi.mock("next/navigation", () => ({
  useRouter: () => ({
    refresh: () => {
      state.refreshes++;
      state.onRefresh?.();
    },
  }),
}));
vi.mock("@/components/user-context", () => ({ useUid: () => "ownerownerow" }));
vi.mock("@/lib/require-user", async () => {
  const { ownerUid } = await import("./owner-store");
  return { requireRouteUser: async () => ({ uid: ownerUid(), admin: true }) };
});
vi.mock("@/lib/auth", async () => {
  const { ownerUid } = await import("./owner-store");
  return { spotifyAccessTokenFor: async () => ({ uid: ownerUid(), accessToken: "t" }) };
});

describe("the component (route modeled by a stubbed fetch)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-10T15:00:00Z"));
    state.strict = false;
    state.cleanups = [];
    state.posts = [];
    state.refreshes = 0;
    state.stored = "s1";
    state.onRefresh = null;
    // The route: one header read, then re-page and store Spotify's snapshot (s2) unless the
    // client's matches; a changed answer carries the snapshot it stored.
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      const { snapshot } = JSON.parse(String(init?.body ?? "{}")) as { snapshot?: string };
      state.posts.push(`${url} snapshot=${snapshot}`);
      if (snapshot === "s2") return Response.json({ ok: true, changed: false });
      state.stored = "s2";
      return Response.json({ ok: true, changed: true, count: 3, snapshot: "s2" });
    });
    vi.resetModules();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  describe("70155-3: a changed playlist costs one header read", () => {
    it("one visit to a changed playlist sends one freshness POST and refreshes once", async () => {
      const { PlaylistTracksSync } = await import("@/components/playlist-tracks-sync");
      // router.refresh() re-renders the server page, which hands the component the stored snapshot.
      state.onRefresh = () => PlaylistTracksSync({ playlistId: "pl1", snapshot: state.stored });
      PlaylistTracksSync({ playlistId: "pl1", snapshot: "s1" });
      await vi.advanceTimersByTimeAsync(1000);
      console.log(`[70204 70155-3] POSTs = ${state.posts.length} [${state.posts.join(", ")}] refreshes = ${state.refreshes} (want 1 and 1)`);
      expect(state.refreshes).toBe(1);
      expect(state.posts).toHaveLength(1);
    });

    it("control: an unchanged playlist re-rendered inside the cooldown sends one POST", async () => {
      state.stored = "s2";
      const { PlaylistTracksSync } = await import("@/components/playlist-tracks-sync");
      PlaylistTracksSync({ playlistId: "pl1", snapshot: "s2" });
      await vi.advanceTimersByTimeAsync(1000);
      PlaylistTracksSync({ playlistId: "pl1", snapshot: "s2" });
      await vi.advanceTimersByTimeAsync(1000);
      console.log(`[70204 70155-3 control] POSTs = ${state.posts.length} refreshes = ${state.refreshes} (want 1 and 0)`);
      expect(state.posts).toHaveLength(1);
      expect(state.refreshes).toBe(0);
    });
  });

  describe("70155-4: StrictMode's double effect keeps the refresh", () => {
    it("a changed playlist under StrictMode (next dev) sends one POST and refreshes the view once", async () => {
      state.strict = true;
      const { PlaylistTracksSync } = await import("@/components/playlist-tracks-sync");
      PlaylistTracksSync({ playlistId: "pl1", snapshot: "s1" });
      await vi.advanceTimersByTimeAsync(1000);
      console.log(`[70204 70155-4] POSTs = ${state.posts.length}, router.refresh() = ${state.refreshes} (want 1 and 1)`);
      expect(state.posts).toHaveLength(1);
      expect(state.refreshes).toBe(1);
    });

    it("control: a view unmounted before the answer lands never refreshes", async () => {
      const { PlaylistTracksSync } = await import("@/components/playlist-tracks-sync");
      PlaylistTracksSync({ playlistId: "pl1", snapshot: "s1" });
      for (const c of state.cleanups) c();
      await vi.advanceTimersByTimeAsync(1000);
      console.log(`[70204 70155-4 control] POSTs = ${state.posts.length}, router.refresh() = ${state.refreshes} (want 1 and 0)`);
      expect(state.posts).toHaveLength(1);
      expect(state.refreshes).toBe(0);
    });

    it("control: without StrictMode the same visit refreshes once", async () => {
      const { PlaylistTracksSync } = await import("@/components/playlist-tracks-sync");
      PlaylistTracksSync({ playlistId: "pl1", snapshot: "s1" });
      await vi.advanceTimersByTimeAsync(1000);
      expect(state.refreshes).toBe(1);
    });
  });

  // Lane 70276 (finding 70211-2, from review 70211): a run that finds its key in `inFlight` joins
  // that promise and skips the cooldown, so the entry must end with the answer or every later
  // visit joins the settled promise and never checks Spotify again. Each call is a mount and
  // running `state.cleanups` is its unmount; s2 is the stubbed route's unchanged snapshot.
  describe("70211-2: a key's in-flight entry ends with its answer", () => {
    async function twoVisits(gapMs: number) {
      const { PlaylistTracksSync } = await import("@/components/playlist-tracks-sync");
      PlaylistTracksSync({ playlistId: "pl1", snapshot: "s2" });
      await vi.advanceTimersByTimeAsync(1000);
      for (const c of state.cleanups.splice(0)) c();
      await vi.advanceTimersByTimeAsync(gapMs);
      PlaylistTracksSync({ playlistId: "pl1", snapshot: "s2" });
      await vi.advanceTimersByTimeAsync(1000);
      for (const c of state.cleanups.splice(0)) c();
    }

    it("an unchanged playlist revisited after the 60 s cooldown is checked again", async () => {
      await twoVisits(61_000);
      console.log(`[70276 70211-2] POSTs over two visits 62 s apart = ${state.posts.length} (want 2)`);
      expect(state.posts).toHaveLength(2);
      expect(state.refreshes).toBe(0);
    });

    it("control: a revisit inside the cooldown sends nothing", async () => {
      await twoVisits(0);
      console.log(`[70276 70211-2 control] POSTs over two visits 1 s apart = ${state.posts.length} (want 1)`);
      expect(state.posts).toHaveLength(1);
      expect(state.refreshes).toBe(0);
    });
  });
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

/** Scripted Spotify: playlist "pl1" is at snapshot s2 holding A and B. */
function spotify() {
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    calls.push(url.replace("https://api.spotify.com/v1", "").replace(/\?.*$/, ""));
    if (url.includes("/playlists/pl1/items")) {
      return Response.json({
        items: ["A", "B"].map((id) => ({ added_at: "2026-12-01T00:00:00Z", item: rawTrack(id) })),
        next: null,
        total: 2,
      });
    }
    if (url.endsWith("/playlists/pl1")) {
      return Response.json({
        id: "pl1",
        name: "Mine",
        owner: { id: "me", display_name: "me" },
        images: [],
        tracks: { total: 2 },
        snapshot_id: "s2",
        public: true,
        collaborative: false,
        description: "",
      });
    }
    return Response.json({ error: { status: 404, message: "unscripted" } }, { status: 404 });
  });
  return calls;
}

async function check(snapshot: string) {
  const { POST } = await import("@/app/api/playlists/[id]/tracks/route");
  const res = await POST(
    new Request("http://127.0.0.1:3000/api/playlists/pl1/tracks", {
      method: "POST", headers: pageUserHeader(process.env.OWNER_UID as string),
      body: JSON.stringify({ snapshot }),
    }),
    { params: Promise.resolve({ id: "pl1" }) },
  );
  return res.json();
}

describe("70155-3: the tracks route answers with the snapshot it stored", () => {
  beforeEach(async () => {
    await resetStore();
    await store.storePlaylists([{ id: "pl1", name: "Mine", ownerId: "me", image: null, trackCount: 2 }], "me");
  });
  afterEach(() => vi.unstubAllGlobals());

  it("a changed playlist: one header read, re-paged, and the reply's snapshot is the stored one", async () => {
    const calls = spotify();
    const reply = await check("s1");
    const stored = await store.getPlaylistSnapshot("pl1");
    console.log(`[70204 route] reply=${JSON.stringify(reply)} stored=${stored} calls=${JSON.stringify(calls)}`);
    expect(reply).toMatchObject({ ok: true, changed: true, count: 2 });
    expect(stored).toBe("s2");
    expect(reply.snapshot).toBe(stored);
    expect(calls.filter((c) => c === "/playlists/pl1")).toHaveLength(1);
  });

  it("control: an unchanged playlist answers changed:false after the one header read, no re-page", async () => {
    const calls = spotify();
    const reply = await check("s2");
    console.log(`[70204 route control] reply=${JSON.stringify(reply)} calls=${JSON.stringify(calls)}`);
    expect(reply).toEqual({ ok: true, changed: false });
    expect(calls).toEqual(["/playlists/pl1"]);
  });
});

describe("70155-5: the docs say the check mounts on every cached visit", () => {
  const root = path.resolve(__dirname, "..");
  const read = (p: string) => fs.readFileSync(path.join(root, p), "utf8");

  it("GOTCHAS no longer says 'rendered only on a snapshot mismatch' and states the per-visit header read", () => {
    const gotchas = read("docs/GOTCHAS.md");
    const claims = /PlaylistTracksSync`\s+is rendered only on a snapshot mismatch/.test(gotchas);
    const states = /`PlaylistTracksSync`\s+is rendered on every visit with a cached track list/.test(gotchas);
    console.log(`[70204 70155-5] GOTCHAS claims mismatch-only = ${claims}, states every cached visit = ${states}`);
    expect(claims).toBe(false);
    expect(states).toBe(true);
  });

  it("the component's header no longer says the page renders it ONLY on a mismatch", () => {
    const comp = read("src/components/playlist-tracks-sync.tsx");
    expect(/renders this ONLY when the playlist's Spotify snapshot_id differs/.test(comp)).toBe(false);
    expect(/renders this on every visit with a cached track list/.test(comp)).toBe(true);
  });

  it("control: the page still mounts it under the cached-list condition alone", () => {
    const page = read("src/app/(app)/playlists/[id]/page.tsx");
    const at = page.indexOf("<PlaylistTracksSync");
    const before = page.slice(Math.max(0, at - 600), at);
    expect(at).toBeGreaterThan(0);
    expect(before).toContain("coldLoad === null");
    expect(/snapshot\s*!==|!==\s*\w*[sS]napshot/.test(before)).toBe(false);
  });
});
