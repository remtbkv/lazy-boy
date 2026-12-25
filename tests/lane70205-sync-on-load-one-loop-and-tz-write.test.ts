// Lane 70205: two costs of the on-load history sync.
//
// 70155-6: SyncOnLoad built a SyncLoop per effect run, so React StrictMode's development double
// effect (mount, cleanup, mount) started two loops and a `next dev` hard load POSTed /api/sync
// twice; dev runs against the live store (GOTCHAS). One loop per tab now, at module scope.
// 70155-8: /api/sync upserted meta.user_tz_offset on every POST that carried the tzoffset
// cookie, debounced or not, where its comment says "Once per load". The upsert now writes only
// when the stored value differs.
//
// Components called as functions with React's useEffect stubbed (the audit's
// lane70155-sync-on-load.test.ts, lane 7943's style); fetch and the document stubbed. The route
// runs over the real db.ts and the throwaway local store (tests/setup.ts); auth(), the token,
// the cookie jar and syncRecentPlays stubbed (as tests/budget-routes.test.ts does). Writes to
// `user_tz_offset` are counted by a trigger on the store file, so a no-op upsert counts 0.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pagePost } from "./page-user";
import { rawClient, resetStore } from "./adversarial/helpers";

const state = vi.hoisted(() => ({
  strict: false,
  posts: 0,
  harvests: 0,
  tz: "-300",
  visibility: "visible",
  listeners: [] as (() => void)[],
  cleanups: [] as (() => void)[],
}));

vi.mock("react", async (orig) => {
  const real = await orig<typeof import("react")>();
  return {
    ...real,
    useEffect: (fn: () => void | (() => void)) => {
      let cleanup = fn();
      if (state.strict) {
        if (typeof cleanup === "function") cleanup();
        cleanup = fn();
      }
      if (typeof cleanup === "function") state.cleanups.push(cleanup);
    },
  };
});
vi.mock("@/components/user-context", () => ({ useUid: () => process.env.OWNER_UID }));
vi.mock("@/lib/auth", () => ({
  auth: async () => ({ user: {}, uid: process.env.OWNER_UID, admin: true }),
  spotifyAccessTokenFor: async () => "tok",
}));
vi.mock("@/lib/spotify", () => ({
  SpotifyError: class SpotifyError extends Error {
    status = 0;
  },
  spotifyClient: () => ({}),
}));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (k: string) => (k === "tzoffset" ? { value: state.tz } : undefined) }),
  headers: async () => new Headers(),
}));
// Lane 71710: production's route runs the cron's step (runOpenApp) behind requireRouteUser; both
// stubbed, the step counted as a harvest.
vi.mock("@/lib/require-user", async () => {
  const { mintUid } = await import("@/lib/identity");
  return { requireRouteUser: async () => ({ uid: mintUid(process.env.OWNER_UID as string), admin: true }) };
});
vi.mock("@/lib/sync/tick-deps", () => ({ liveTickDeps: () => ({}) }));
vi.mock("@/lib/sync/tick", () => ({
  runOpenApp: async () => {
    state.harvests++;
    return { ran: true };
  },
}));
vi.mock("@/lib/sync/history", () => ({
  // A harvest stamps last_sync, as the real one does, so the route's 60 s debounce answers the
  // next POST.
  syncRecentPlays: async () => {
    state.harvests++;
    const { rawClient } = await import("./adversarial/helpers");
    await (await rawClient()).execute({
      sql: `INSERT INTO meta (key, value) VALUES ('last_sync', ?)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      args: [new Date().toISOString()],
    });
    return { added: 0, skipped: false };
  },
}));

const toggle = (v: "visible" | "hidden") => {
  state.visibility = v;
  for (const fn of [...state.listeners]) fn();
};

describe("70155-6: one SyncLoop per tab", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-10T15:00:00Z"));
    state.strict = false;
    state.posts = 0;
    state.visibility = "visible";
    state.listeners = [];
    state.cleanups = [];
    vi.stubGlobal("document", {
      get visibilityState() {
        return state.visibility;
      },
      addEventListener: (_t: string, fn: () => void) => void state.listeners.push(fn),
      removeEventListener: (_t: string, fn: () => void) => {
        state.listeners = state.listeners.filter((f) => f !== fn);
      },
    });
    vi.stubGlobal("fetch", async (url: string) => {
      if (url !== "/api/sync") throw new Error(`unexpected fetch ${url}`);
      state.posts++;
      return Response.json({ ok: true, skipped: true, intervalMs: 120_000 });
    });
    vi.resetModules();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("a hard load under StrictMode (next dev) POSTs /api/sync once, and the next comes 2 min later", async () => {
    state.strict = true;
    const { SyncOnLoad } = await import("@/components/sync-on-load");
    SyncOnLoad();
    await vi.advanceTimersByTimeAsync(1000);
    console.log(`70155-6: POST /api/sync on one StrictMode load = ${state.posts} (want 1)`);
    expect(state.posts).toBe(1);
    await vi.advanceTimersByTimeAsync(119_000);
    expect(state.posts).toBe(2);
    expect(state.listeners).toHaveLength(1);
  });

  it("a remount 30 s after the load starts no second loop", async () => {
    const { SyncOnLoad } = await import("@/components/sync-on-load");
    SyncOnLoad();
    await vi.advanceTimersByTimeAsync(30_000);
    state.cleanups.pop()?.();
    SyncOnLoad();
    await vi.advanceTimersByTimeAsync(1000);
    console.log(`70155-6: POST /api/sync after a remount 30 s in = ${state.posts} (want 1)`);
    expect(state.posts).toBe(1);
    await vi.advanceTimersByTimeAsync(89_000); // 2 min after the load
    expect(state.posts).toBe(2);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(state.posts).toBe(3);
  });

  it("control: without StrictMode one load POSTs once, and the loop's next POST is 2 min later", async () => {
    const { SyncOnLoad } = await import("@/components/sync-on-load");
    SyncOnLoad();
    await vi.advanceTimersByTimeAsync(1000);
    expect(state.posts).toBe(1);
    await vi.advanceTimersByTimeAsync(119_000);
    expect(state.posts).toBe(2);
  });

  it("control: an unmount with no remount stops the loop and its tab-return listener", async () => {
    const { SyncOnLoad } = await import("@/components/sync-on-load");
    SyncOnLoad();
    await vi.advanceTimersByTimeAsync(1000);
    state.cleanups.pop()?.();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    toggle("hidden");
    toggle("visible");
    await vi.advanceTimersByTimeAsync(1000);
    expect(state.posts).toBe(1);
    expect(state.listeners).toHaveLength(0);
  });

  it("control: a remount after a real unmount starts a fresh loop that catches up at once", async () => {
    const { SyncOnLoad } = await import("@/components/sync-on-load");
    SyncOnLoad();
    await vi.advanceTimersByTimeAsync(1000);
    state.cleanups.pop()?.();
    await vi.advanceTimersByTimeAsync(60_000);
    SyncOnLoad();
    await vi.advanceTimersByTimeAsync(1000);
    expect(state.posts).toBe(2);
  });
});

describe("70155-8: /api/sync writes user_tz_offset only when it changes", () => {
  const writes = async () => {
    const c = await rawClient();
    const r = await c.execute("SELECT n FROM lane70205_tz_writes");
    return Number(r.rows[0].n);
  };
  const stored = async () => {
    const c = await rawClient();
    const r = await c.execute("SELECT value FROM meta WHERE key = 'user_tz_offset'");
    return r.rows[0] ? String(r.rows[0].value) : null;
  };
  const sixPosts = async () => {
    const { POST } = await import("@/app/api/sync/route");
    const answers: string[] = [];
    for (let i = 0; i < 6; i++) {
      const r = await POST(pagePost());
      const b = (await r.json()) as { skipped?: unknown };
      answers.push(b.skipped === true ? "debounced" : "synced");
      await new Promise((res) => setTimeout(res, 20)); // the route writes the offset without awaiting it
      vi.setSystemTime(Date.now() + 30_000);
    }
    return answers;
  };

  beforeEach(async () => {
    await resetStore();
    const c = await rawClient();
    await c.executeMultiple(`
      CREATE TABLE IF NOT EXISTS lane70205_tz_writes (n INTEGER NOT NULL);
      DELETE FROM lane70205_tz_writes;
      INSERT INTO lane70205_tz_writes (n) VALUES (0);
      CREATE TRIGGER IF NOT EXISTS lane70205_tz_ins AFTER INSERT ON meta WHEN NEW.key = 'user_tz_offset'
        BEGIN UPDATE lane70205_tz_writes SET n = n + 1; END;
      CREATE TRIGGER IF NOT EXISTS lane70205_tz_upd AFTER UPDATE ON meta WHEN NEW.key = 'user_tz_offset'
        BEGIN UPDATE lane70205_tz_writes SET n = n + 1; END;
    `);
    // Lane 71710: production's forUser serves only a uid an identity read named in this process.
    const { forUserAt } = await import("@/lib/db");
    const { mintUid } = await import("@/lib/identity");
    forUserAt(mintUid(process.env.OWNER_UID as string), "lazyboy");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-10T15:00:00Z"));
    state.tz = "-300";
    state.harvests = 0;
  });
  afterEach(() => vi.useRealTimers());

  it("six POSTs 30 s apart with one offset write user_tz_offset once", async () => {
    const answers = await sixPosts();
    const n = await writes();
    console.log(
      `70155-8: answers ${answers.join(",")}; user_tz_offset writes = ${n}, harvests = ${state.harvests} (want 1)`,
    );
    // Lane 71710: production's route has no 60 s debounce (the step's lease and policy decide), so
    // every POST runs it; the offset is still written once.
    expect(answers).toEqual(["synced", "synced", "synced", "synced", "synced", "synced"]);
    expect(n).toBe(1);
    expect(await stored()).toBe("-300");
  });

  it("control: a POST with a changed offset still writes it", async () => {
    await sixPosts();
    expect(await stored()).toBe("-300");
    const before = await writes();
    state.tz = "-240";
    const { POST } = await import("@/app/api/sync/route");
    expect((await POST(pagePost())).status).toBe(200);
    await new Promise((res) => setTimeout(res, 20));
    const n = (await writes()) - before;
    console.log(`70155-8 control: writes for one POST after the offset changed to -240 = ${n} (want 1)`);
    expect(n).toBe(1);
    expect(await stored()).toBe("-240");
  });
});
