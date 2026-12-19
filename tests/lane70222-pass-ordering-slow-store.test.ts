// Lane 70222 (findings 70156-6 and 70156-7, from lane 70156's hand mutants F03 and S05): two orderings the suite held only because the local SQLite
// file answers in microseconds.
//
// F03: refreshAfterDurationArrivals awaits recomputeAllTimeStats before rebuildHomePayload, which
//   embeds the totals (src/lib/db.ts). On the production store the recompute is a full plays scan.
//   With `void recomputeAllTimeStats(u)` the rebuild read the old totals whenever the scan was
//   slower than the rebuild's first reads. Here the totals' meta write is held 300 ms, and the
//   test awaits that held write before it reads the payload.
// S05: recomputeSkipFlags bumps write_seq after writing its verdicts, because its caller's batch
//   bumped BEFORE them, and a read landing in between caches pre-verdict rows under the new key
//   (db.ts: "audit 2026-08-19, T1.4"). Here that read is made to land in the window: the hook runs
//   the day read just before the skip pass's own read.
//
// Real store (tests/setup.ts), the faithful next/cache stub (tests/stubs/next-cache-faithful.ts)
// for S05, no Spotify. The store client is wrapped as tests/lane70147-*.test.ts wraps it.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { InStatement } from "@libsql/client";

const hooks = vi.hoisted(() => ({
  slowAllTime: false,
  heldWrite: null as null | Promise<unknown>,
  beforeSkipPass: null as null | (() => Promise<unknown>),
}));
vi.mock("@libsql/client", async (orig) => {
  const real = (await orig()) as typeof import("@libsql/client");
  return {
    ...real,
    createClient: (cfg: Parameters<typeof real.createClient>[0]) => {
      const c = real.createClient(cfg);
      // Since lane 71482 the totals' write is a batch (recomputeAllTimeStats' upsert from the
      // stored columns), held the same way as the meta write below.
      const batch = c.batch.bind(c);
      c.batch = ((stmts: Parameters<typeof batch>[0], mode?: Parameters<typeof batch>[1]) => {
        const sqls = stmts.map((s) => (typeof s === "string" ? s : Array.isArray(s) ? s[0] : s.sql));
        if (hooks.slowAllTime && sqls.some((s) => s.includes("SELECT 'alltime_stats', json_object("))) {
          const held = new Promise((r) => setTimeout(r, 300)).then(() => batch(stmts, mode));
          hooks.heldWrite = held;
          return held;
        }
        return batch(stmts, mode);
      }) as typeof c.batch;
      const execute = c.execute.bind(c);
      c.execute = (async (stmt: InStatement, args?: unknown) => {
        const sql = typeof stmt === "string" ? stmt : stmt.sql;
        const a = typeof stmt === "string" ? [] : (stmt.args as unknown[]);
        if (hooks.slowAllTime && sql.startsWith("INSERT INTO meta") && Array.isArray(a) && a[0] === "alltime_stats") {
          const held = new Promise((r) => setTimeout(r, 300)).then(() =>
            (execute as (s: unknown, a?: unknown) => ReturnType<typeof execute>)(stmt, args),
          );
          hooks.heldWrite = held;
          return held;
        }
        if (hooks.beforeSkipPass && sql.includes("firstPending")) {
          const run = hooks.beforeSkipPass;
          hooks.beforeSkipPass = null;
          await run();
        }
        return (execute as (s: unknown, a?: unknown) => ReturnType<typeof execute>)(stmt, args);
      }) as typeof c.execute;
      return c;
    },
  };
});
vi.mock("next/cache", async () => await import("./stubs/next-cache-faithful"));

import { __cache } from "./stubs/next-cache-faithful";
import { isSkip } from "@/lib/skip-rule";
import { ownerStore } from "./owner-store";
import { play, rawClient, resetStore } from "./adversarial/helpers";

const store = ownerStore();

describe("70156-6 (F03): the payload rebuilt after a duration lands carries the recomputed totals", () => {
  beforeEach(async () => {
    await resetStore();
    hooks.slowAllTime = false;
  });

  it("with the totals' write held 300 ms (a slow full scan)", async () => {
    const D = "2026-07-08";
    await store.recordPlays([play("p0", `${D}T10:00:00.000Z`, 200_000)]);
    // x was filed 45 s after p0's end with no duration (an import), so it was ruled 0.
    const c = await rawClient();
    await c.execute("INSERT INTO tracks (id, name, artist, uri, duration_ms) VALUES ('x', 'Song x', 'Artist x', 'spotify:track:x', NULL)");
    await c.execute(`INSERT INTO plays (track_id, played_at, skipped, ctx_orphan) VALUES ('x', '${D}T10:00:45.000Z', 0, 0)`);
    await store.recomputeAllTimeStats();
    const built = await store.rebuildHomePayload();
    expect(built.allTime.plays).toBe(2);
    expect(isSkip(`${D}T10:00:00.000Z`, `${D}T10:00:45.000Z`, 200_000)).toBe(1);
    hooks.slowAllTime = true;
    await store.storeSavedTracks([
      { id: "x", artist: "Artist x", title: "Song x", uri: "spotify:track:x", albumImage: null, durationMs: 200_000 },
    ]);
    expect(hooks.heldWrite).not.toBeNull();
    await hooks.heldWrite;
    const payload = await store.getHomePayload();
    console.log(`payload allTime.plays after the duration landed: ${payload?.allTime.plays} (want 1)`);
    expect(payload?.allTime.plays).toBe(1);
  });
});

describe("70156-7 (S05): a day read landing between the insert's batch and the skip pass is not served after it", () => {
  beforeEach(async () => {
    await resetStore();
    __cache.clear();
    hooks.beforeSkipPass = null;
  });

  // A ends 10:00, C ends 10:10 (200 s songs): C ran in full. B, ending 10:09:30, arrives late:
  // C ran 30 s, a skip, so the day lists A and B only.
  const D = "2026-12-08";
  const A = play("A", `${D}T10:00:00.000Z`, 200_000);
  const B = play("B", `${D}T10:09:30.000Z`, 200_000);
  const C = play("C", `${D}T10:10:00.000Z`, 200_000);
  const ids = async () => (await store.getPlaysByDay(D, 0)).map((r) => r.id).sort();

  it("control: with no read in the window the day drops C", async () => {
    await store.recordPlays([A]);
    await store.recordPlays([C]);
    expect(await ids()).toEqual(["A", "C"]);
    await store.recordPlays([B]);
    expect(await ids()).toEqual(["A", "B"]);
  });

  it("a read between the batch and the skip pass", async () => {
    await store.recordPlays([A]);
    await store.recordPlays([C]);
    expect(await ids()).toEqual(["A", "C"]);
    let mid: string[] = [];
    hooks.beforeSkipPass = async () => {
      mid = await ids();
    };
    await store.recordPlays([B]);
    const after = await ids();
    console.log(`read in the window: ${JSON.stringify(mid)}; read after the call: ${JSON.stringify(after)}`);
    expect(mid).toEqual(["A", "B", "C"]);
    expect(after).toEqual(["A", "B"]);
  });
});
