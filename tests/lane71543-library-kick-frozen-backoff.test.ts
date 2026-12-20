// Lane 71543 (finding 70155-2, from lane 70155's client sync audit; decided by lane 71590, DECIDED.md
// Q18: "back off the library kick after a "skipped"/"frozen" answer until the mode changes").
// In freeze, /api/playlists/sync answers a store that has synced before with `skipped: "frozen"`
// (lib/playlists-sync.ts, finding 70145-1), and the kick read nothing of a skip
// (playlists-sync.tsx `if (!coldStart || !res.ok) return;`), so its 60 s COOLDOWN_MS was the only
// back-off: each Home or Playlists visit a minute apart sent one more gated POST for as long as
// the freeze lasted. The kick now holds after a "frozen" answer until a /api/sync reply (the
// browser's one view of the mode, noteSyncReply) no longer says "freeze".
//
// The repo has no DOM test environment: PlaylistsSync is called as a function with React's hooks
// stubbed (lane 70203's style); useEffect runs its body once per call, one call per visit.
// Real: playlists-sync.tsx, lib/budget/sync-interval.ts, lib/user-storage.ts. Stubbed: fetch
// (the scan route's reply), the router, the uid.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  posts: 0,
  reply: { ok: true, skipped: "frozen" } as Record<string, unknown>,
}));

vi.mock("react", async (orig) => {
  const real = await orig<typeof import("react")>();
  // useRef: PlaylistsSync holds onRefresh in a ref (lane 71792, 71787-2).
  return { ...real, useEffect: (fn: () => void) => void fn(), useRef: <T>(v: T) => ({ current: v }) };
});
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => {} }) }));
vi.mock("@/components/user-context", () => ({ useUid: () => "ownerownerow" }));

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-18T15:00:00Z"));
  state.posts = 0;
  state.reply = { ok: true, skipped: "frozen" };
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (url === "/api/playlists/sync" && init?.method === "POST") {
      state.posts++;
      return Response.json(state.reply);
    }
    if (url.startsWith("/api/tasks/")) return Response.json({ error: "not found" }, { status: 404 });
    throw new Error(`unexpected fetch ${url}`);
  });
  vi.resetModules();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const threeHoursAgo = () => new Date(Date.now() - 3 * 60 * 60_000).toISOString();

// `visits` Home or Playlists visits 61 s apart (past the 60 s cooldown) over a store synced 3 h ago.
async function visits(n: number, syncedAt: () => string | null = threeHoursAgo) {
  const { PlaylistsSync } = await import("@/components/playlists-sync");
  for (let i = 0; i < n; i++) {
    PlaylistsSync({ syncedAt: syncedAt() });
    await vi.advanceTimersByTimeAsync(61_000);
  }
  return state.posts;
}

describe("70155-2: the library kick backs off after a frozen answer until the mode changes", () => {
  it("in freeze, 10 visits a minute apart send one POST /api/playlists/sync", async () => {
    const posts = await visits(10);
    console.log(`70155-2 freeze, 10 visits 61 s apart: POST /api/playlists/sync = ${posts} (want 1)`);
    expect(posts).toBe(1);
  });

  it("a /api/sync reply that still says freeze keeps the hold; one that does not lifts it", async () => {
    const { noteSyncReply } = await import("@/lib/budget/sync-interval");
    await visits(1);
    noteSyncReply({ ok: true, skipped: "freeze", intervalMs: 300_000 });
    expect(await visits(3)).toBe(1);
    // Economy: /api/sync harvests again (a cooldown skip here), and the kick is the fallback again.
    noteSyncReply({ ok: true, skipped: true, intervalMs: 300_000 });
    state.reply = { ok: true, taskId: "task-1" };
    expect(await visits(3)).toBe(4);
  });

  it("a failed /api/sync reply (no interval) does not lift the hold", async () => {
    const { noteSyncReply } = await import("@/lib/budget/sync-interval");
    await visits(1);
    noteSyncReply(null);
    expect(await visits(3)).toBe(1);
  });

  it("an empty store still gets its kick in freeze after a hold (the server scans it)", async () => {
    await visits(1);
    state.reply = { ok: true, taskId: "task-1" };
    expect(await visits(1, () => null)).toBe(2);
  });

  it.each(["fresh", "rate-limited"])("a %s skip holds nothing: each visit past the cooldown kicks, as before", async (reason) => {
    state.reply = { ok: true, skipped: reason };
    expect(await visits(4)).toBe(4);
  });
});
