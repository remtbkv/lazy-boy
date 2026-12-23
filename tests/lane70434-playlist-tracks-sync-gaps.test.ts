// Lane 70434 (hand mutants over src/components/playlist-tracks-sync.tsx at 4ed4f1c): the
// behaviors no test held. Each case names the mutant it kills (REPORT.md, lane folder): a new
// snapshot inside the minute is still checked (the cooldown is keyed by playlist AND snapshot,
// the file's own header), a failed answer (a 503 page, a dropped connection) never refreshes the
// view, a rate-limited answer neither refreshes nor re-asks inside the minute, and the signed-out
// 401 clears this browser.
//
// Harness as lane 70204's: no DOM, PlaylistTracksSync called as a function with React's hooks
// stubbed; the last describe makes useEffect deps-aware (lane 70276's slots: one per effect,
// re-run, cleanup first, only when its deps change). Real: playlist-tracks-sync.tsx. Stubbed:
// fetch (the tracks route's replies), the router, the uid; clearIfSignedOut is the real one
// wrapped to record its calls.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Inst = { slots: { deps?: unknown[]; cleanup?: void | (() => void) }[]; i: number };

const state = vi.hoisted(() => ({
  posts: [] as string[],
  refreshes: 0,
  reply: null as null | ((snapshot: string | undefined) => Response | Promise<Response>),
  cleared: [] as { status: number; uid: string }[],
  inst: null as null | { slots: { deps?: unknown[]; cleanup?: void | (() => void) }[]; i: number },
  router: { refresh: () => void state.refreshes++ },
}));

vi.mock("react", async (orig) => {
  const real = await orig<typeof import("react")>();
  return {
    ...real,
    useEffect: (fn: () => void | (() => void), deps?: unknown[]) => {
      const inst = state.inst;
      if (!inst) {
        fn();
        return;
      }
      const idx = inst.i++;
      const slot = inst.slots[idx];
      const same =
        slot && deps && slot.deps && deps.length === slot.deps.length && deps.every((d, k) => Object.is(d, slot.deps![k]));
      if (same) return;
      if (slot && typeof slot.cleanup === "function") slot.cleanup();
      inst.slots[idx] = { deps, cleanup: fn() };
    },
  };
});
vi.mock("next/navigation", () => ({ useRouter: () => state.router }));
vi.mock("@/components/user-context", () => ({ useUid: () => "ownerownerow" }));
vi.mock("@/lib/user-storage", async (orig) => {
  const real = await orig<typeof import("@/lib/user-storage")>();
  return {
    ...real,
    clearIfSignedOut: (res: Response, uid: string) => {
      if (real.isSignedOutResponse(res)) state.cleared.push({ status: res.status, uid });
      return real.clearIfSignedOut(res, uid);
    },
  };
});

// The route: snapshots s1 and s3 are current (unchanged), anything else re-pages to s2.
const routeReply = (snapshot: string | undefined) =>
  snapshot === "s1" || snapshot === "s3"
    ? Response.json({ ok: true, changed: false })
    : Response.json({ ok: true, changed: true, count: 3, snapshot: "s2" });

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-11T15:00:00Z"));
  state.posts = [];
  state.refreshes = 0;
  state.reply = routeReply;
  state.cleared = [];
  state.inst = null;
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const { snapshot } = JSON.parse(String(init?.body ?? "{}")) as { snapshot?: string };
    state.posts.push(`${url} snapshot=${snapshot}`);
    return state.reply!(snapshot);
  });
  vi.resetModules();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function visit(snapshot: string) {
  const { PlaylistTracksSync } = await import("@/components/playlist-tracks-sync");
  PlaylistTracksSync({ playlistId: "pl1", snapshot });
  await vi.advanceTimersByTimeAsync(1000);
}

describe("the cooldown is keyed by playlist and snapshot", () => {
  it("a visit with a new snapshot 10 s after a check is checked (T02)", async () => {
    await visit("s1");
    await vi.advanceTimersByTimeAsync(10_000);
    await visit("s3");
    console.log(`[70434 T02] POSTs = ${JSON.stringify(state.posts)} (want s1 then s3)`);
    expect(state.posts).toEqual(["/api/playlists/pl1/tracks snapshot=s1", "/api/playlists/pl1/tracks snapshot=s3"]);
  });

  it("control: the same snapshot 10 s later is not", async () => {
    await visit("s1");
    await vi.advanceTimersByTimeAsync(10_000);
    await visit("s1");
    expect(state.posts).toHaveLength(1);
  });
});

describe("a failed or rate-limited answer never refreshes the view", () => {
  it("a 503 HTML page (not JSON) is not a change (T10)", async () => {
    state.reply = () => new Response("<html>503</html>", { status: 503, headers: { "content-type": "text/html" } });
    await visit("s1");
    console.log(`[70434 T10] 503 page: POSTs = ${state.posts.length}, router.refresh() = ${state.refreshes} (want 1 and 0)`);
    expect(state.posts).toHaveLength(1);
    expect(state.refreshes).toBe(0);
  });

  it("a dropped connection is not a change (T10)", async () => {
    state.reply = () => Promise.reject(new TypeError("Failed to fetch"));
    await visit("s1");
    expect(state.refreshes).toBe(0);
  });

  it("a 429 neither refreshes nor re-asks inside the minute, and the visit after it asks again", async () => {
    state.reply = () => Response.json({ ok: false, error: "rate limited" }, { status: 429 });
    await visit("s1");
    await vi.advanceTimersByTimeAsync(30_000);
    await visit("s1");
    const inMinute = state.posts.length;
    await vi.advanceTimersByTimeAsync(31_000);
    await visit("s1");
    console.log(`[70434 429] POSTs inside the minute = ${inMinute}, after it = ${state.posts.length}, refreshes = ${state.refreshes} (want 1, 2, 0)`);
    expect(inMinute).toBe(1);
    expect(state.posts).toHaveLength(2);
    expect(state.refreshes).toBe(0);
  });
});

describe("a signed-out 401 clears this browser's user data", () => {
  it("on the freshness check's reply (T06)", async () => {
    state.reply = () =>
      Response.json({ error: "signed out" }, { status: 401, headers: { "x-lb-signed-out": "1" } });
    await visit("s1");
    console.log(`[70434 T06] cleared: ${JSON.stringify(state.cleared)}, refreshes = ${state.refreshes}`);
    expect(state.cleared).toEqual([{ status: 401, uid: "ownerownerow" }]);
    expect(state.refreshes).toBe(0);
  });
});

// One mounted PlaylistTracksSync rendered with each snapshot in turn (a re-render, not a remount).
async function renders(...snapshots: string[]) {
  const { PlaylistTracksSync } = await import("@/components/playlist-tracks-sync");
  const inst: Inst = { slots: [], i: 0 };
  for (const snapshot of snapshots) {
    state.inst = inst;
    inst.i = 0;
    PlaylistTracksSync({ playlistId: "pl1", snapshot });
    state.inst = null;
    await vi.advanceTimersByTimeAsync(10_000);
  }
  for (const s of inst.slots) if (typeof s.cleanup === "function") s.cleanup();
}

describe("a re-render with a new snapshot re-runs the check (deps-aware)", () => {
  it("the page re-rendered from s1 to s3 (an edit stored elsewhere) checks s3 (T14)", async () => {
    await renders("s1", "s3");
    console.log(`[70434 T14] POSTs = ${JSON.stringify(state.posts)} (want s1 then s3)`);
    expect(state.posts).toEqual(["/api/playlists/pl1/tracks snapshot=s1", "/api/playlists/pl1/tracks snapshot=s3"]);
  });

  it("control: the re-render with the snapshot the route just stored sends nothing", async () => {
    await renders("s0", "s2");
    console.log(`[70434 T14 control] POSTs = ${JSON.stringify(state.posts)}, refreshes = ${state.refreshes} (want s0 only, 1)`);
    expect(state.posts).toEqual(["/api/playlists/pl1/tracks snapshot=s0"]);
    expect(state.refreshes).toBe(1);
  });
});
