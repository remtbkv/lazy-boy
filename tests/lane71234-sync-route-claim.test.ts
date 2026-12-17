// Lane 71234 (hand mutants over src/app/api/sync/route.ts since 9b745ffd): the onload-sync claim
// (8ee51695) over the REAL db.ts acquireLock and the throwaway local store (tests/setup.ts); auth(),
// the token, the cookie jar and syncRecentPlays stubbed as in
// tests/lane70205-sync-on-load-one-loop-and-tz-write.test.ts. Only Date is faked.
// - K1: route.ts:14-15 "a poll under 60 s after any sync ... is skipped" and :46-47 "this one frees
//   at 60 s, where the check above lets a sync through": skipped at 59.999 s, synced at 60 s.
// - K2: a claim whose sync failed (no last_sync stamp) still holds the window, and frees at 60 s
//   (:45-47, `acquireLock("onload-sync", STALE_MS - 1)`; db.ts acquireLock frees a lock only once
//   `CAST(meta.value AS INTEGER) < :now`).
// - K3: :45 "A failed claim skips, as the tick's failed stamp does" and :22 "Every 200 carries
//   the tab's next interval": a throwing claim answers 200 `skipped: "store unavailable"` with
//   intervalMs and calls no Spotify.
// - K4: a lost claim answers 200 skipped with intervalMs (:22) and calls no Spotify.
// - K5: the tab's claim key (:50 `acquireLock("onload-sync", STALE_MS - 1)`) is apart from the
//   cron tick's 90 s stamp (cron/sync/route.ts:86 `acquireLock("tick", TICK_WINDOW_MS)`): a poll
//   60 s after a tick's sync syncs, and the tick's next stamp stays free.
// Landed by lane 71282 for findings 71234-1 (K3, K4) and 71234-2 (K5, the claim key apart from the tick's).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rawClient, resetStore } from "./adversarial/helpers";

const state = vi.hoisted(() => ({
  harvests: 0,
  harvest: "ok" as "ok" | "fail",
  lockThrows: false,
}));

vi.mock("@/lib/auth", () => ({
  auth: async () => ({ user: {}, uid: process.env.OWNER_UID, admin: true }),
  spotifyAccessTokenFor: async () => "tok",
}));
vi.mock("@/lib/spotify", () => ({
  SpotifyError: class SpotifyError extends Error {
    status = 500;
  },
  spotifyClient: () => ({}),
}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));
vi.mock("@/lib/db", async (orig) => {
  const real = await orig<typeof import("@/lib/db")>();
  return {
    ...real,
    forUser: (uid: Parameters<typeof real.forUser>[0]) => {
      const s = real.forUser(uid);
      return {
        ...s,
        acquireLock: (...a: Parameters<typeof s.acquireLock>) =>
          state.lockThrows ? Promise.reject(new Error("store unavailable (test)")) : s.acquireLock(...a),
      };
    },
  };
});
vi.mock("@/lib/sync/history", () => ({
  // A harvest that lands stamps last_sync, as recordPlays does; a failed one stamps nothing.
  syncRecentPlays: async () => {
    state.harvests++;
    if (state.harvest === "fail") throw new Error("Spotify 500 (test)");
    const { rawClient } = await import("./adversarial/helpers");
    await (await rawClient()).execute({
      sql: `INSERT INTO meta (key, value) VALUES ('last_sync', ?)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      args: [new Date().toISOString()],
    });
    return { added: 1 };
  },
}));

const T0 = Date.UTC(2026, 11, 17, 12, 0, 0);
const post = async () => {
  const { POST } = await import("@/app/api/sync/route");
  const r = await POST();
  return { status: r.status, body: (await r.json()) as Record<string, unknown> };
};

describe("lane 71234: /api/sync's debounce and onload-sync claim over the real store", () => {
  beforeEach(async () => {
    await resetStore();
    state.harvests = 0;
    state.harvest = "ok";
    state.lockThrows = false;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("K1: after a sync, a POST at 59.999 s is skipped and one at 60 s syncs", async () => {
    expect((await post()).body).toMatchObject({ ok: true, added: 1 });
    vi.setSystemTime(T0 + 59_999);
    expect((await post()).body).toEqual({ ok: true, skipped: true, intervalMs: 120_000 });
    vi.setSystemTime(T0 + 60_000);
    expect((await post()).body).toMatchObject({ ok: true, added: 1, intervalMs: 120_000 });
    expect(state.harvests).toBe(2);
  });

  it("K2: a claim whose sync failed holds the window until 60 s, then frees", async () => {
    state.harvest = "fail";
    expect((await post()).status).toBe(500);
    state.harvest = "ok";
    vi.setSystemTime(T0 + 59_999);
    expect((await post()).body).toEqual({ ok: true, skipped: true, intervalMs: 120_000 });
    vi.setSystemTime(T0 + 60_000);
    expect((await post()).body).toMatchObject({ ok: true, added: 1 });
    expect(state.harvests).toBe(2);
  });

  it("K3: a claim that throws answers 200 skipped 'store unavailable' with the interval, no Spotify call", async () => {
    state.lockThrows = true;
    const errs = vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await post();
    errs.mockRestore();
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ ok: true, skipped: "store unavailable", intervalMs: 120_000 });
    expect(state.harvests).toBe(0);
  });

  it("K4: a lost claim answers 200 skipped with the interval, no Spotify call", async () => {
    const c = await rawClient();
    await c.execute({
      sql: "INSERT INTO meta (key, value) VALUES ('lock:onload-sync', ?)",
      args: [`${T0 + 30_000}:other`],
    });
    expect(await post()).toEqual({ status: 200, body: { ok: true, skipped: true, intervalMs: 120_000 } });
    expect(state.harvests).toBe(0);
  });

  it("K5: the tab's claim and the cron tick's 90 s stamp are separate windows", async () => {
    // The cron tick stamped `tick` (cron/sync/route.ts acquireLock("tick", TICK_WINDOW_MS = 90_000))
    // and its harvest stamped last_sync at T0. A tab poll at 60 s passes the debounce and must sync.
    const c = await rawClient();
    await c.executeMultiple(
      `INSERT INTO meta (key, value) VALUES ('lock:tick', '${T0 + 90_000}:cron');
       INSERT INTO meta (key, value) VALUES ('last_sync', '${new Date(T0).toISOString()}')
         ON CONFLICT(key) DO UPDATE SET value = excluded.value;`,
    );
    vi.setSystemTime(T0 + 60_000);
    expect((await post()).body).toMatchObject({ ok: true, added: 1 });
    // ...and the tab's claim leaves the next tick's stamp free.
    await c.execute("DELETE FROM meta WHERE key = 'lock:tick'");
    const { ownerStore } = await import("./owner-store");
    expect(await ownerStore().acquireLock("tick", 90_000)).not.toBeNull();
  });
});
