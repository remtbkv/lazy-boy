// Lane 71492 (P2 hardening, Codex review of Dec 18, items 1, 2 and 4, in the director's
// CODEX_REVIEW_0835.md): each case reproduces one reported hypothesis on the real throwaway store
// (tests/setup.ts) before the fix, and pins the fixed behavior.
//   1. A skip pass that read the chain, then lost the race to a writer that changed the row's
//      predecessor or its song's duration and ruled the row anew, wrote its stale answer over the new one.
//   2. meta.alltime_dirty was missed or cleared while a real play was pending: a batch that re-opened a
//      successor the totals already counted, and a recompute whose batch ran after a cut-off writer
//      landed a pending play; and an empty harvest never looked at the flag.
//   4. A duration changing from one known value to another re-opened nothing, through any of the three
//      track writers; and a plain tail append still ran the skip pass's read.
// The forced interleavings wrap the store client's batch (as tests/lane8596-* does): a one-shot hook,
// armed for the first batch a predicate matches, runs the competing writer to completion before that
// batch goes to the store, so the stale writer always commits last. A cut-off call is a SQLite trigger
// that aborts the skip pass's fill once (as tests/lane71482-alltime-accumulator.test.ts (4b) does).
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

type Stmt = string | { sql: string };
const sqlOf = (s: unknown) => (typeof s === "string" ? s : String((s as Stmt & { sql: string }).sql));
let hook: { when: (sqls: string[]) => boolean; run: () => Promise<void> } | null = null;
let recording: string[] | null = null;
vi.mock("@libsql/client", async (orig) => {
  const real = (await orig()) as typeof import("@libsql/client");
  return {
    ...real,
    createClient: (cfg: Parameters<typeof real.createClient>[0]) => {
      const c = real.createClient(cfg);
      const batch = c.batch.bind(c);
      const execute = c.execute.bind(c);
      c.execute = ((stmt: Parameters<typeof execute>[0], args?: unknown) => {
        recording?.push(sqlOf(stmt));
        return (execute as (a: unknown, b?: unknown) => ReturnType<typeof execute>)(stmt, args);
      }) as typeof c.execute;
      c.batch = (async (stmts: Parameters<typeof batch>[0], mode?: Parameters<typeof batch>[1]) => {
        const sqls = stmts.map(sqlOf);
        for (const s of sqls) recording?.push(s);
        const h = hook;
        if (h && h.when(sqls)) {
          hook = null;
          await h.run();
        }
        return batch(stmts, mode);
      }) as typeof c.batch;
      return c;
    },
  };
});

import { allTimeStats } from "@/lib/skip-rule";
import { ownerStore } from "./owner-store";
import { play, rawClient, resetStore, track } from "./adversarial/helpers";
import { F1_ALLTIME, F1_PLAYS, f1Record, type F1Label } from "./fixtures/history-f1";

const store = ownerStore();
const D = "2026-12-08";
const at = (hms: string) => `${D}T${hms}.000Z`;

async function sql(text: string, args: (string | number | null)[] = []) {
  const c = await rawClient();
  return (await c.execute({ sql: text, args })).rows;
}
async function meta(key: string): Promise<string | null> {
  const r = await sql("SELECT value FROM meta WHERE key = ?", [key]);
  return r[0] ? String(r[0].value) : null;
}
async function four(): Promise<{ plays: number; uniqueTracks: number; durationMs: number; since: string | null }> {
  const o = JSON.parse((await meta("alltime_stats")) ?? "null") as Record<string, unknown>;
  return { plays: o.plays as number, uniqueTracks: o.uniqueTracks as number, durationMs: o.durationMs as number, since: (o.since ?? null) as string | null };
}
/** [skipped, listened_ms] of the real play of `trackId` at `playedAt`. */
async function row(trackId: string, playedAt: string): Promise<[number | null, number | null]> {
  const r = await sql("SELECT skipped, listened_ms AS ms FROM plays WHERE track_id = ? AND played_at = ?", [trackId, playedAt]);
  return [r[0].skipped === null ? null : Number(r[0].skipped), r[0].ms === null ? null : Number(r[0].ms)];
}
/** skip-rule.ts allTimeStats over the stored rows: the totals the stored verdicts imply. */
async function chainTotals() {
  const rows = await sql(
    `SELECT p.played_at AS playedAt, p.track_id AS trackId, t.duration_ms AS durationMs, p.skipped AS skipped
     FROM plays p LEFT JOIN tracks t ON t.id = p.track_id
     WHERE (p.context_type IS NULL OR p.context_type <> 'backfill') ORDER BY p.played_at, p.track_id`,
  );
  return allTimeStats(
    rows.map((r) => ({
      playedAt: String(r.playedAt),
      trackId: String(r.trackId),
      durationMs: r.durationMs === null ? null : Number(r.durationMs),
      skipped: r.skipped === null ? null : Number(r.skipped),
    })),
  );
}
const recs = (labels: F1Label[]) => labels.map(f1Record);
const f1At = (l: F1Label) => F1_PLAYS.find((p) => p.label === l)!.playedAt;
const isSkipPassWrite = (sqls: string[]) => sqls.some((s) => /^UPDATE plays SET (skipped|listened_ms) = \?/.test(s));
const isRecomputeBatch = (sqls: string[]) => sqls.some((s) => s.startsWith("DELETE FROM meta WHERE key = 'alltime_dirty'"));
const isHarvestWrite = (sqls: string[]) => sqls.some((s) => s.includes("INSERT OR IGNORE INTO plays"));

const CUTOFF = `CREATE TRIGGER lane71492_cutoff BEFORE UPDATE OF listened_ms ON plays
  WHEN OLD.listened_ms IS NULL AND NEW.listened_ms IS NOT NULL
  BEGIN SELECT RAISE(ABORT, 'lane 71492 cut-off'); END`;
async function cutOff(run: () => Promise<unknown>): Promise<string> {
  await sql(CUTOFF);
  try {
    await run();
    return "";
  } catch (e) {
    return String(e);
  } finally {
    await sql("DROP TRIGGER lane71492_cutoff");
  }
}

afterEach(() => {
  hook = null;
  recording = null;
});

describe("71492 item 1: a stale skip pass never overwrites a newer derivation", () => {
  // X (200 s) ends 10:00:00 and S (180 s) ends 10:05:00: from X, S ran its whole 180 s. G (200 s), ending
  // 10:04:30, lands late: S then ran 30 s of 180 s, a skip worth 30,000 ms.
  const X = play("X", at("10:00:00"), 200_000);
  const S = play("S", at("10:05:00"), 180_000);
  const G = play("G", at("10:04:30"), 200_000);

  it("predecessor: the pass that read S pending from X commits after G's harvest ruled S from G", async () => {
    await resetStore();
    await store.recordPlays([X]);
    await store.recordPlays([S]);
    expect(await row("S", S.playedAt)).toEqual([0, 180_000]);
    // S pending, as an import or a cut-off pass leaves it, with the flag that says so.
    await sql("UPDATE plays SET skipped = NULL, listened_ms = NULL WHERE track_id = 'S'");
    await sql("INSERT INTO meta (key, value) VALUES ('alltime_dirty', '1') ON CONFLICT(key) DO UPDATE SET value = '1'");
    let mid: [number | null, number | null] | null = null;
    hook = {
      when: isSkipPassWrite,
      run: async () => {
        await store.recordPlays([G]);
        mid = await row("S", S.playedAt);
      },
    };
    await store.recomputeAllTimeStats();
    const end = await row("S", S.playedAt);
    console.log(`71492 item 1 predecessor: S after G's harvest ${JSON.stringify(mid)}, after the stale pass ${JSON.stringify(end)}`);
    expect(mid).toEqual([1, 30_000]);
    expect(end).toEqual([1, 30_000]);
    expect(await four()).toEqual({ plays: 2, uniqueTracks: 2, durationMs: 400_000, since: X.playedAt });
    expect(await four()).toEqual(await chainTotals());
  });

  // C ends 10:05:00 with no known duration: from X it ran 300 s under the 10-minute fallback. Its duration
  // then lands as 100 s: it ran its whole 100 s.
  it("duration: the pass that read C with no duration commits after the harvest that landed C's 100 s", async () => {
    await resetStore();
    const C = play("C", at("10:05:00"), null);
    await store.recordPlays([X]);
    await store.recordPlays([C]);
    expect(await row("C", C.playedAt)).toEqual([0, 300_000]);
    await sql("UPDATE plays SET skipped = NULL, listened_ms = NULL WHERE track_id = 'C'");
    await sql("INSERT INTO meta (key, value) VALUES ('alltime_dirty', '1') ON CONFLICT(key) DO UPDATE SET value = '1'");
    let mid: [number | null, number | null] | null = null;
    hook = {
      when: isSkipPassWrite,
      run: async () => {
        await store.recordPlays([{ ...C, durationMs: 100_000 }]);
        mid = await row("C", C.playedAt);
      },
    };
    await store.recomputeAllTimeStats();
    const end = await row("C", C.playedAt);
    console.log(`71492 item 1 duration: C after the arrival ${JSON.stringify(mid)}, after the stale pass ${JSON.stringify(end)}`);
    expect(mid).toEqual([0, 100_000]);
    expect(end).toEqual([0, 100_000]);
    expect(await four()).toEqual(await chainTotals());
  });
});

describe("71492 item 2: alltime_dirty stays set while a real play is pending", () => {
  // G (tB, 180 s) lands late between F1's p5 and p6: G ran its whole 180 s, and p6 now ran 120 s of 200 s.
  // The totals: F1's with p6's 200,000 replaced by 120,000, plus G's 180,000 and one play.
  const G = { ...f1Record("p2"), playedAt: "2026-11-15T09:58:00.000Z" };
  const WITH_G = { ...F1_ALLTIME, plays: 6, durationMs: 1_380_000 - 200_000 + 120_000 + 180_000 };

  // [Lane 71601's port onto mu/deploy-p4a: an empty recordPlays sends no statement on this line
  // (tests/isolation/open.test.ts T8), so main's "an empty harvest" variants settle the flag with an
  // unchanged harvest here, the next harvest with rows.]
  for (const next of ["an unchanged harvest"] as const) {
    it(`a recompute whose batch lands after a cut-off writer's pending play keeps the flag; ${next} then settles it`, async () => {
      await resetStore();
      await store.recordPlays(recs(F1_PLAYS.map((p) => p.label)));
      expect(await four()).toEqual(F1_ALLTIME);
      await sql("INSERT INTO meta (key, value) VALUES ('alltime_dirty', '1') ON CONFLICT(key) DO UPDATE SET value = '1'");
      let writer = "";
      hook = {
        when: isRecomputeBatch,
        run: async () => {
          writer = await cutOff(() => store.recordPlays([G]));
        },
      };
      await store.recomputeAllTimeStats();
      const pending = Number((await sql("SELECT COUNT(*) AS n FROM plays WHERE listened_ms IS NULL AND context_type IS NULL"))[0].n);
      const dirtyAfter = await meta("alltime_dirty");
      console.log(`71492 item 2a: writer ${writer}; pending ${pending}; dirty after the recompute ${dirtyAfter}; totals ${JSON.stringify(await four())}`);
      expect(writer).toContain("cut-off");
      expect(pending).toBe(2);
      expect(dirtyAfter).toBe("1");
      await store.recordPlays(recs(["p7"]));
      console.log(`71492 item 2a after ${next}: ${JSON.stringify(await four())} dirty ${await meta("alltime_dirty")}`);
      expect(await row("tB", G.playedAt)).toEqual([0, 180_000]);
      expect(await row("tA", f1At("p6"))).toEqual([0, 120_000]);
      expect(await four()).toEqual(WITH_G);
      expect(await meta("alltime_dirty")).toBeNull();
    });
  }

  it("a batch whose tail append re-opens a successor a concurrent append already counted sets the flag; an unchanged harvest settles it", async () => {
    await resetStore();
    await store.recordPlays(recs(["p1", "p2", "p3", "p4", "p5"]));
    // Harvest X read p5 as the newest play, then harvest Y landed p7 before X's batch.
    let writer = "";
    hook = {
      when: isHarvestWrite,
      run: async () => {
        await store.recordPlays(recs(["p7"]));
        await sql(CUTOFF);
      },
    };
    try {
      await store.recordPlays(recs(["p6"]));
    } catch (e) {
      writer = String(e);
    } finally {
      await sql("DROP TRIGGER IF EXISTS lane71492_cutoff");
    }
    const p7 = await row("tA", f1At("p7"));
    const dirtyAfter = await meta("alltime_dirty");
    console.log(`71492 item 2b: X ${writer}; p7 ${JSON.stringify(p7)}; dirty ${dirtyAfter}; totals ${JSON.stringify(await four())}`);
    expect(writer).toContain("cut-off");
    expect(p7).toEqual([null, null]);
    expect(dirtyAfter).toBe("1");
    await store.recordPlays(recs(["p7"]));
    expect(await row("tA", f1At("p7"))).toEqual([1, 0]);
    expect(await four()).toEqual(F1_ALLTIME);
    expect(await meta("alltime_dirty")).toBeNull();
  });

  // Tried for the review's "no throughId advance while dirty": the flag is set with nothing pending (a
  // skip pass filled its rows, its recompute not yet run) and the stored totals are off by 1,000 ms. An
  // append advances on top of them and is cut off before its recompute; the next unchanged tick reads the
  // flag and recomputes. This passes at the branch point: the advance never outlives the flag.
  it("(not reproduced) an advance while the flag is set is overwritten by the recompute the flag triggers", async () => {
    await resetStore();
    await store.recordPlays(recs(["p1", "p2", "p3", "p4", "p5", "p6"]));
    const good = JSON.parse((await meta("alltime_stats"))!) as Record<string, number>;
    await sql("UPDATE meta SET value = ? WHERE key = 'alltime_stats'", [JSON.stringify({ ...good, durationMs: good.durationMs + 1000 })]);
    await sql("INSERT INTO meta (key, value) VALUES ('alltime_dirty', '1') ON CONFLICT(key) DO UPDATE SET value = '1'");
    hook = {
      when: isRecomputeBatch,
      run: async () => {
        throw new Error("lane 71492 cut-off before the recompute");
      },
    };
    await expect(store.recordPlays(recs(["p7"]))).rejects.toThrow(/cut-off/);
    await store.recordPlays(recs(["p7"]));
    expect(await four()).toEqual(F1_ALLTIME);
    expect(await meta("alltime_dirty")).toBeNull();
  });
});

describe("71492 item 4: a duration change re-rules the song's plays through each track writer", () => {
  // X (200 s) ends 10:00:00, Y ends 10:01:40: Y ran 100 s. At 200 s Y is a play (100 >= 80); corrected
  // to 300 s it is a skip (100 < 120). Its listened_ms stays 100,000 either way; the totals drop Y.
  const X = play("X", at("10:00:00"), 200_000);
  const Y = play("Y", at("10:01:40"), 200_000);
  const writers: [string, () => Promise<unknown>][] = [
    ["recordPlays", () => store.recordPlays([{ ...Y, durationMs: 300_000 }])],
    ["storePlaylistTracks", () => store.storePlaylistTracks("PL", [track("Y", { durationMs: 300_000, album: "Album Y" })], "s2")],
    ["storeSavedTracks", () => store.storeSavedTracks([track("Y", { durationMs: 300_000, album: "Album Y" })])],
  ];
  for (const [name, write] of writers) {
    it(`${name}: 200 s -> 300 s flips Y to a skip and the totals drop it`, async () => {
      await resetStore();
      await store.recordPlays([X]);
      await store.recordPlays([Y]);
      expect(await row("Y", Y.playedAt)).toEqual([0, 100_000]);
      expect((await four()).plays).toBe(2);
      await write();
      const dur = Number((await sql("SELECT duration_ms AS d FROM tracks WHERE id = 'Y'"))[0].d);
      console.log(`71492 item 4 ${name}: tracks.duration_ms ${dur}; Y ${JSON.stringify(await row("Y", Y.playedAt))}; totals ${JSON.stringify(await four())}`);
      expect(dur).toBe(300_000);
      expect(await row("Y", Y.playedAt)).toEqual([1, 100_000]);
      expect(await four()).toEqual({ plays: 1, uniqueTracks: 1, durationMs: 200_000, since: X.playedAt });
    });
  }

  it("a known duration that goes unknown re-rules too: Y under the 10-minute fallback is a play again", async () => {
    await resetStore();
    await store.recordPlays([X]);
    await store.recordPlays([{ ...Y, durationMs: 300_000 }]);
    expect(await row("Y", Y.playedAt)).toEqual([1, 100_000]);
    await store.recordPlays([{ ...Y, durationMs: null }]);
    expect(await row("Y", Y.playedAt)).toEqual([0, 100_000]);
    expect((await four()).plays).toBe(2);
  });

  it("statement count: a tail append sends no skip pass read; a late (gap) insert still sends one", async () => {
    await resetStore();
    await store.recordPlays([X]);
    await store.recordPlays([play("Z", at("10:10:00"), 200_000)]);
    const passReads = (sqls: string[]) => sqls.filter((s) => s.includes("WITH firstPending")).length;
    recording = [];
    await store.recordPlays([play("T", at("10:20:00"), 200_000)]);
    const tail = recording;
    recording = [];
    await store.recordPlays([play("L", at("10:05:00"), 200_000)]);
    const gap = recording;
    recording = null;
    console.log(`71492 item 4 statements: tail append ${tail.length} (skip pass reads ${passReads(tail)}); gap insert ${gap.length} (skip pass reads ${passReads(gap)})`);
    expect(passReads(tail)).toBe(0);
    expect(passReads(gap)).toBeGreaterThanOrEqual(1);
    expect(await row("T", at("10:20:00"))).toEqual([0, 200_000]);
    // L ran 300 s from X, capped at its 200 s; Z after L ran 300 s, capped at 200 s.
    expect(await row("L", at("10:05:00"))).toEqual([0, 200_000]);
    expect(await row("Z", at("10:10:00"))).toEqual([0, 200_000]);
    expect(await four()).toEqual(await chainTotals());
  });

  it("the batch's pending read is one probe of idx_plays_listened_null", async () => {
    const src = readFileSync(path.resolve(__dirname, "..", "src", "lib", "db.ts"), "utf8");
    const m = /sql: `(SELECT 1 AS pending FROM plays l[^`]*)`/.exec(src);
    expect(m, "the pending read in db.ts").not.toBeNull();
    await resetStore();
    const plan = (await sql(`EXPLAIN QUERY PLAN ${m![1]}`)).map((r) => String(r.detail));
    console.log(`71492 item 4 pending read plan: ${JSON.stringify(plan)}`);
    expect(plan).toEqual([expect.stringMatching(/^SCAN l USING (COVERING )?INDEX idx_plays_listened_null$/)]);
  });
});
