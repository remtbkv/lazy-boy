// Lane 8310, finding 7898-2 (copied from audit 7898's red test lane7898-double-submit.test.ts and
// extended). startCleanAction holds a store lock because "two clicks landing before React commits
// the disabled state used to run TWO cleans — two identically-named playlists" (actions.ts, audit
// 2026-08-19 wave 2, A8). mergeAction, saveQueueAction and saveCompareDiffAction are driven by the
// same kind of button (dock.tsx, `disabled={pending}` from useTransition) and took no lock, so the
// same double submit (or a second tab or device) ran them twice: merge created two identical
// playlists, and two Save-queue walks skipped through one device's queue at once, each collecting
// part of it. Each now takes the clean lock pattern: per user for Save queue, per sorted source set
// for merge, per source pair (the name the dock builds from it) for Save compare diff. A second call
// while the lock is held answers ok:false with a short "already running" sentence and makes no
// Spotify call; the lock is released on success, on a throw and on an ok:false answer.
//
// Real actions -> getSpotify -> Service -> Resources -> HttpClient over a scripted Spotify behind a
// stubbed fetch; the store is the throwaway SQLite file from tests/setup.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearUserBuckets } from "@/lib/user-bucket";

vi.mock("next/server", () => ({ after: () => {} }));
vi.mock("next/navigation", () => ({
  unstable_rethrow: () => {},
  redirect: () => {
    throw new Error("REDIRECT /login");
  },
}));
vi.mock("@/lib/require-user", async () => {
  const { ownerUid } = await import("./owner-store");
  return { requireActionUser: async () => ({ uid: ownerUid(), admin: true }) };
});
vi.mock("@/lib/auth", async () => {
  const { ownerUid } = await import("./owner-store");
  const t = () => ({ uid: ownerUid(), accessToken: "t" });
  return {
    signIn: async () => {},
    signOut: async () => {},
    spotifyAccessTokenFor: async () => t(),
    readSpotifyAccessToken: async () => t(),
    getValidAccessTokenFor: async () => t(),
  };
});

const MERGE_BUSY = "A merge of these playlists is already running.";
const QUEUE_BUSY = "Save queue is already running.";
const DIFF_BUSY = "A save of this comparison is already running.";

const uri = (id: string) => `spotify:track:${id}`;
const rawTrack = (u: string) => ({
  id: u.split(":")[2],
  uri: u,
  name: u,
  artists: [{ name: "artist" }],
  album: { name: "al", images: [] },
  duration_ms: 200_000,
  type: "track",
});

// `failOnce`: "METHOD /path" lines that answer one 404 the first time they are hit.
function scriptedSpotify(opts: {
  playlists?: Record<string, string[]>;
  current?: string;
  queue?: string[];
  failOnce?: string[];
}) {
  const s = {
    playlists: opts.playlists ?? {},
    playing: (opts.current ?? null) as string | null,
    queue: [...(opts.queue ?? [])],
    volume: 50,
    created: [] as { id: string; uris: string[] }[],
    calls: 0,
    failOnce: new Set(opts.failOnce ?? []),
  };
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = init?.method ?? "GET";
    const path = url.pathname.replace("/v1", "");
    s.calls++;
    await new Promise((r) => setTimeout(r, 20)); // one round trip
    if (s.failOnce.delete(`${method} ${path}`)) {
      return Response.json({ error: { status: 404, message: "scripted" } }, { status: 404 });
    }
    if (method === "GET" && path === "/me/player") {
      return s.playing
        ? Response.json({ is_playing: true, progress_ms: 42_000, item: rawTrack(s.playing), device: { volume_percent: s.volume } })
        : new Response(null, { status: 204 });
    }
    if (method === "PUT" && path === "/me/player/volume") {
      s.volume = Number(url.searchParams.get("volume_percent"));
      return new Response(null, { status: 204 });
    }
    if (method === "POST" && path === "/me/player/queue") {
      s.queue.push(url.searchParams.get("uri")!);
      return new Response(null, { status: 204 });
    }
    if (method === "POST" && path === "/me/player/next") {
      s.playing = s.queue.shift() ?? null;
      return new Response(null, { status: 204 });
    }
    if (method === "PUT" && path.startsWith("/me/player/")) return new Response(null, { status: 204 });
    if (method === "POST" && path === "/me/playlists") {
      const id = `new${s.created.length + 1}`;
      s.created.push({ id, uris: [] });
      return Response.json({ id }, { status: 201 });
    }
    const m = path.match(/^\/playlists\/([^/]+)(\/items)?$/);
    if (m && method === "POST" && m[2]) {
      const body = JSON.parse(String(init?.body ?? "{}")) as { uris: string[] };
      s.created.find((c) => c.id === m[1])?.uris.push(...body.uris);
      return Response.json({ snapshot_id: "s" }, { status: 201 });
    }
    if (m && method === "GET" && m[2]) {
      const items = s.playlists[m[1]] ?? [];
      return Response.json({ items: items.map((u) => ({ added_at: null, item: rawTrack(u) })), total: items.length, next: null });
    }
    if (m && method === "GET") {
      return Response.json({
        id: m[1],
        name: m[1].toUpperCase(),
        description: "",
        owner: { id: "me", display_name: "me" },
        tracks: { total: (s.playlists[m[1]] ?? []).length },
        images: [],
        public: false,
        collaborative: false,
        snapshot_id: "snap",
      });
    }
    return new Response("unscripted", { status: 500 });
  });
  return s;
}

async function settle<T>(p: Promise<T>): Promise<T> {
  await vi.runAllTimersAsync();
  return p;
}

const LISTS = { aaa: [uri("a1"), uri("a2")], bbb: [uri("b1")], ccc: [uri("c1")] };

describe("7898-2: an action run twice at once", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    // Each case starts with empty per-user windows: Save queue takes two walks per five minutes and
    // the library writes ten a minute (lanes 71750 and 71805), and these cases share one user.
    clearUserBuckets();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("Merge double-submitted creates one playlist; the second answers already running and calls no Spotify", async () => {
    const { mergeAction } = await import("@/app/(app)/actions");
    const solo = scriptedSpotify({ playlists: LISTS });
    expect((await settle(mergeAction(process.env.OWNER_UID as string, ["aaa", "bbb"]))).ok).toBe(true);
    const soloCalls = solo.calls;

    const s = scriptedSpotify({ playlists: LISTS });
    // The second click names the same set in another order: still the same merge.
    const out = await settle(Promise.all([mergeAction(process.env.OWNER_UID as string, ["aaa", "bbb"]), mergeAction(process.env.OWNER_UID as string, ["bbb", "aaa"])]));
    console.log(`[8310 merge] outcomes=${JSON.stringify(out)} playlistsCreated=${s.created.length} calls=${s.calls}/${soloCalls}`);
    expect(s.created.length).toBe(1);
    expect(out[0]).toMatchObject({ ok: true, name: "AAA + BBB", count: 3 });
    expect(out[1]).toEqual({ ok: false, error: MERGE_BUSY });
    expect(s.calls).toBe(soloCalls);
  });

  it("Merges of different source sets at once both run (the lock is per source set)", async () => {
    const { mergeAction } = await import("@/app/(app)/actions");
    const s = scriptedSpotify({ playlists: LISTS });
    const out = await settle(Promise.all([mergeAction(process.env.OWNER_UID as string, ["aaa", "bbb"]), mergeAction(process.env.OWNER_UID as string, ["aaa", "ccc"])]));
    expect(out.map((o) => o.ok)).toEqual([true, true]);
    expect(s.created.length).toBe(2);
  });

  it("Save queue double-submitted walks the queue once and saves it whole", async () => {
    const queue = Array.from({ length: 20 }, (_, i) => uri(`q${i}`));
    const s = scriptedSpotify({ current: uri("cur"), queue });
    const { saveQueueAction } = await import("@/app/(app)/actions");
    const out = await settle(Promise.all([saveQueueAction(process.env.OWNER_UID as string), saveQueueAction(process.env.OWNER_UID as string)]));
    console.log(
      `[8310 queue] outcomes=${JSON.stringify(out)} playlistsCreated=${s.created.length} ` +
        `sizes=${s.created.map((c) => c.uris.length).join(",")} volume=${s.volume}`,
    );
    expect(s.created.length).toBe(1);
    expect(s.created[0].uris).toEqual(queue);
    expect(out[0]).toMatchObject({ ok: true, count: 20 });
    expect(out[1]).toEqual({ ok: false, error: QUEUE_BUSY });
    expect(s.volume).toBe(50);
  });

  it("Save queue run again after the first finished runs (released on success)", async () => {
    const s = scriptedSpotify({ current: uri("cur"), queue: [uri("q0"), uri("q1")] });
    const { saveQueueAction } = await import("@/app/(app)/actions");
    expect(await settle(saveQueueAction(process.env.OWNER_UID as string))).toMatchObject({ ok: true, count: 2 });
    s.playing = uri("cur2");
    s.queue = [uri("r0")];
    expect(await settle(saveQueueAction(process.env.OWNER_UID as string))).toMatchObject({ ok: true, count: 1 });
    expect(s.created.length).toBe(2);
  });

  it("Save compare diff double-submitted creates one playlist; the second answers already running", async () => {
    const s = scriptedSpotify({});
    const { saveCompareDiffAction } = await import("@/app/(app)/actions");
    const kept = [uri("k1"), uri("k2")];
    const out = await settle(
      Promise.all([saveCompareDiffAction(process.env.OWNER_UID as string, "AAA minus BBB", kept), saveCompareDiffAction(process.env.OWNER_UID as string, "AAA minus BBB", kept)]),
    );
    expect(s.created.length).toBe(1);
    expect(s.created[0].uris).toEqual(kept);
    expect(out[0]).toEqual({ ok: true, count: 2 });
    expect(out[1]).toEqual({ ok: false, error: DIFF_BUSY });
  });

  it("a lock taken by a call that threw is released, so the next call runs", async () => {
    const { mergeAction, saveCompareDiffAction } = await import("@/app/(app)/actions");
    const s = scriptedSpotify({
      playlists: LISTS,
      failOnce: ["GET /playlists/aaa", "POST /me/playlists"],
    });
    const failedMerge = await settle(mergeAction(process.env.OWNER_UID as string, ["aaa", "bbb"]));
    expect(failedMerge.ok).toBe(false);
    expect(failedMerge).not.toEqual({ ok: false, error: MERGE_BUSY });
    // The merge's failed read consumed only its own line; the create's 404 is for the diff below.
    const failedDiff = await settle(saveCompareDiffAction(process.env.OWNER_UID as string, "AAA minus BBB", [uri("k1")]));
    expect(failedDiff.ok).toBe(false);
    expect(failedDiff).not.toEqual({ ok: false, error: DIFF_BUSY });
    expect(s.created.length).toBe(0);

    expect(await settle(mergeAction(process.env.OWNER_UID as string, ["bbb", "aaa"]))).toMatchObject({ ok: true, count: 3 });
    expect(await settle(saveCompareDiffAction(process.env.OWNER_UID as string, "AAA minus BBB", [uri("k1")]))).toEqual({ ok: true, count: 1 });
    expect(s.created.length).toBe(2);
  });
});
