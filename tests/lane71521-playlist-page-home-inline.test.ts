// Lane 71521: three test-only findings, one file so each mock serves the case that needs it.
//
// 71390-1: the playlist page's <Tracks> success return hands TrackList `canRemove={canRemove}`
//   (page.tsx:222). lane70706-playlist-detail-gaps D10 reads only the prop on the <Tracks> element,
//   and lane8355 calls <Tracks> only on failed reads, so `canRemove={!canRemove}` there passed every
//   test: a first visit to a followed playlist would offer "Remove from this playlist". Here <Tracks>
//   is called as lane8355 does and the returned TrackList's canRemove is read.
// 71392-1: Home's inline path (home/page.tsx:53 and :57) can drop the opening day's rows. The inline
//   case of lane70173-home-page saw getPlaysByDay answer [], so `initialTracks = []` passed. Here it
//   answers one row, which DenHome must receive.
// 71395-2: /api/playlists/[id]/tracks returns the gate's own refusal (route.ts:13). Deleting that
//   line fell through to :15-16's bare 401, losing the gate's 503 retry-after and the signed-out
//   marker. Same pattern as lane70754-metrics-gate-answer.
//
// The playlist cases run the real page over the throwaway store with a scripted fetch (lane70706's
// harness); the Home cases swap in lane70173's fixed-answer store through forUser while state.home is
// set; the route cases mock requireRouteUser and spotifyAccessTokenFor.
import type { ReactElement } from "react";
import { pageUserHeader } from "@/lib/user-storage";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ownerStore } from "./owner-store";
import { resetStore } from "./adversarial/helpers";

const state = vi.hoisted(() => ({
  home: false,
  gate: null as Response | null,
  tokenCalls: [] as unknown[],
  token: "t" as string | null,
  daily: [] as { day: string }[],
  plays: [] as unknown[],
  calls: [] as string[],
}));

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
    requireRouteUser: async () => state.gate ?? { uid: ownerUid(), admin: true },
  };
});
vi.mock("@/lib/auth", async () => {
  const { ownerUid } = await import("./owner-store");
  return {
    auth: async () => ({ user: { name: "Rem Turatbekov" } }),
    readSpotifyAccessToken: async () => ({ uid: ownerUid(), accessToken: "t" }),
    spotifyAccessTokenFor: async (uid: unknown) => {
      state.tokenCalls.push(uid);
      return state.token;
    },
  };
});
vi.mock("@/lib/tz", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/tz")>();
  return {
    ...real,
    tzOffsetMinutes: async (s: Parameters<typeof real.tzOffsetMinutes>[0]) => (state.home ? 0 : real.tzOffsetMinutes(s)),
    // Lane 71548 (7806-5): Home also reads the cookie alone for the times it renders.
    cookieTzOffsetMinutes: async () => (state.home ? 0 : real.cookieTzOffsetMinutes()),
    cookieDayZone: async () => (state.home ? 0 : real.cookieDayZone()),
    // Lane 72720 (call 2 A): the day reads take the zone.
    tzDayZone: async (s: Parameters<typeof real.tzDayZone>[0]) => (state.home ? 0 : real.tzDayZone(s)),
  };
});
vi.mock("@/lib/db", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/db")>();
  const homeStore = {
    getHomePayload: async () => {
      throw new Error("store hiccup");
    },
    getCurrentHomePayload: async () => {
      throw new Error("store hiccup");
    },
    getHistoryManifest: async () => null,
    getCaptureHealth: async () => null,
    getDailyStats: async (tz: number, days: number) => {
      state.calls.push(`getDailyStats(${tz}, ${days})`);
      return state.daily;
    },
    getAllTimeStats: async () => ({ plays: 0, durationMs: 0, since: null }),
    getPlaysByDay: async (day: string, tz: number) => {
      state.calls.push(`getPlaysByDay(${day}, ${tz})`);
      return state.plays;
    },
    rebuildHomePayload: async () => {},
  };
  return {
    ...real,
    forUser: (uid: Parameters<typeof real.forUser>[0]) => (state.home ? homeStore : real.forUser(uid)),
  };
});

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
const named = (root: unknown, name: string) =>
  all(root).find((e) => typeof e.type === "function" && (e.type as { name: string }).name === name);

// lane70706's scripted Spotify: the header names `owner`, the items page lists A and B.
function spotify(id: string, owner: string) {
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes(`/playlists/${id}/items`)) {
      return Response.json({
        items: ["A", "B"].map((t) => ({
          added_at: "2026-12-01T00:00:00Z",
          item: { id: t, name: `Song ${t}`, uri: `spotify:track:${t}`, type: "track", artists: [{ name: "A" }], album: { name: "Al", images: [] }, duration_ms: 200_000 },
        })),
        next: null,
        total: 2,
      });
    }
    if (url.endsWith(`/playlists/${id}`)) {
      return Response.json({ id, name: `Live ${id}`, description: "", owner: { id: owner, display_name: owner }, tracks: { total: 2 }, images: [], snapshot_id: "live-snap" });
    }
    return Response.json({ error: { status: 404, message: "unscripted" } }, { status: 404 });
  });
}

// Load the module graphs once under their own timeout (70227), so no case's 15 s goes on the cold transform.
beforeAll(async () => {
  await import("@/app/(app)/playlists/[id]/page");
  await import("@/app/(app)/home/page");
  await import("@/app/api/playlists/[id]/tracks/route");
}, 120_000);

describe("71390-1: the cold path's TrackList gets <Tracks>' remove gate as is", () => {
  const store = ownerStore();
  beforeEach(resetStore);
  afterEach(() => vi.unstubAllGlobals());

  async function coldList(id: string, owner: string) {
    await store.storePlaylists([{ id, name: id, ownerId: owner, image: null, trackCount: 2 }], "me");
    spotify(id, owner);
    const { default: Page } = await import("@/app/(app)/playlists/[id]/page");
    const root = await Page({ params: Promise.resolve({ id }) });
    const cold = withProp(root, "load")[0];
    if (!cold) throw new Error("no <Tracks> element in the page");
    const out = (await (cold.type as (p: unknown) => Promise<El>)(cold.props)) as El;
    const tracks = out.props.tracks as { id: string }[] | undefined;
    console.log(`[71521 71390-1] id=${id} owner=${owner} tracksProp=${cold.props.canRemove} list=${(out.type as { name?: string }).name} canRemove=${out.props.canRemove} tracks=${tracks?.map((t) => t.id).join(",")}`);
    return { cold, out, tracks };
  }

  it("a followed playlist someone else owns: the loaded list offers no remove", async () => {
    const { cold, out, tracks } = await coldList("fol", "them");
    expect(cold.props.canRemove).toBe(false);
    expect(tracks?.map((t) => t.id)).toEqual(["A", "B"]);
    expect(out.props.playlistId).toBe("fol");
    expect(out.props.canRemove).toBe(false);
  });

  it("control: my own playlist: the loaded list may remove", async () => {
    const { cold, out, tracks } = await coldList("mine", "me");
    expect(cold.props.canRemove).toBe(true);
    expect(tracks?.map((t) => t.id)).toEqual(["A", "B"]);
    expect(out.props.canRemove).toBe(true);
  });
});

describe("71392-1: Home's inline path hands DenHome the opening day's rows", () => {
  beforeEach(() => {
    state.home = true;
    state.calls = [];
  });
  afterEach(() => {
    state.home = false;
    state.daily = [];
    state.plays = [];
  });

  it("payload read fails: DenHome opens on the newest day with that day's row", async () => {
    const row = { trackId: "T1", name: "Song T1", playedAt: "2026-12-08T10:00:00Z" };
    state.daily = [{ day: "2026-12-08" }, { day: "2026-12-07" }];
    state.plays = [row];
    const { default: HomePage } = await import("@/app/(app)/home/page");
    const den = named(await HomePage(), "DenHome");
    console.log(`[71521 71392-1] calls=${JSON.stringify(state.calls)} initialDay=${den?.props.initialDay} initialTracks=${JSON.stringify(den?.props.initialTracks)}`);
    expect(state.calls).toContain("getPlaysByDay(2026-12-08, 0)");
    expect(den?.props.initialDay).toBe("2026-12-08");
    expect(den?.props.initialTracks).toEqual([row]);
  });
});

describe("71395-2: /api/playlists/[id]/tracks answers with the gate's own refusal", () => {
  beforeEach(() => {
    state.gate = null;
    state.tokenCalls = [];
    state.token = "t";
  });
  afterEach(() => vi.unstubAllGlobals());

  const call = async () => {
    const { POST } = await import("@/app/api/playlists/[id]/tracks/route");
    const { SIGNED_OUT_HEADER } = await import("@/lib/user-storage");
    const req = new Request("http://127.0.0.1:3000/api/playlists/p1/tracks", { method: "POST", headers: pageUserHeader(process.env.OWNER_UID as string), body: JSON.stringify({ snapshot: "s1" }) });
    const res = await POST(req, { params: Promise.resolve({ id: "p1" }) });
    return { req, res, SIGNED_OUT_HEADER };
  };

  it.each([
    ["unavailable", () => Response.json({ error: "unavailable", retry: true }, { status: 503, headers: { "retry-after": "5" } })],
    ["signed out", () => Response.json({ error: "unauthorized" }, { status: 401, headers: { "x-lb-signed-out": "1" } })],
  ])("%s: the gate's Response is returned as is, no token read, body unread", async (_label, make) => {
    const fetches: string[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      fetches.push(String(input));
      return Response.json({}, { status: 500 });
    });
    const gate = make();
    state.gate = gate;
    const { req, res, SIGNED_OUT_HEADER } = await call();
    const seen = {
      same: res === gate,
      status: res.status,
      retryAfter: res.headers.get("retry-after"),
      signedOut: res.headers.get(SIGNED_OUT_HEADER),
      tokenCalls: state.tokenCalls.length,
      bodyRead: req.bodyUsed,
      fetches,
    };
    console.log(`[71521 71395-2 ${_label}] ${JSON.stringify(seen)}`);
    expect(seen).toEqual({
      same: true,
      status: gate.status,
      retryAfter: gate.headers.get("retry-after"),
      signedOut: gate.headers.get(SIGNED_OUT_HEADER),
      tokenCalls: 0,
      bodyRead: false,
      fetches: [],
    });
  });

  it("control: a signed-in caller with no Spotify token gets the route's own 401, no signed-out marker", async () => {
    state.token = null;
    const { res, SIGNED_OUT_HEADER } = await call();
    expect({ status: res.status, signedOut: res.headers.get(SIGNED_OUT_HEADER), tokenCalls: state.tokenCalls.length }).toEqual({
      status: 401,
      signedOut: null,
      tokenCalls: 1,
    });
  });
});
