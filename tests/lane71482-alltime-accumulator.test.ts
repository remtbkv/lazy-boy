// Lane 71482 (P2b, docs/multi-user/PLAN.md §8.3 and T16; lane 71479's PLAN_LANES.md "71482 P2b"):
// the all-time totals advance in SQL at the end of recordPlays' write batch over the rowid range
// `plays.id > throughId`, only when no real play in that range is pending (otherwise the batch
// sets meta.alltime_dirty); a tail append gets `skipped` and `listened_ms` with its insert,
// guarded so they are written only if the predecessor read in the read batch is still the newest
// real play before it at commit; the recompute reads the stored columns of `plays` only; the
// daily heal records meta.alltime_drift when the stored totals were wrong.
//
// Known answers from fixture F1 (tests/fixtures/history-f1.ts) on the real throwaway store
// (tests/setup.ts), through the owner's recordPlays; the concurrent cases are two real calls
// started together, not mocks.
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { allTimeStats } from "@/lib/skip-rule";
import { ownerStore } from "./owner-store";
import { rawClient, resetStore } from "./adversarial/helpers";
import { q, runScript, verifyLine } from "./lane8112-helpers";
import { F1_ALLTIME, F1_PLAYS, f1CatalogSql, f1Play, f1Record, type F1Label } from "./fixtures/history-f1";
import type { PlayRecord } from "@/lib/db";

const store = ownerStore();
const ALL: F1Label[] = F1_PLAYS.map((p) => p.label);
const recs = (labels: F1Label[]) => labels.map(f1Record);

type Totals = { plays: number; uniqueTracks: number; durationMs: number; since: string | null };
const four = (o: Record<string, unknown>): Totals => ({
  plays: o.plays as number,
  uniqueTracks: o.uniqueTracks as number,
  durationMs: o.durationMs as number,
  since: (o.since ?? null) as string | null,
});

async function sql(text: string, args: (string | number | null)[] = []) {
  const c = await rawClient();
  return (await c.execute({ sql: text, args })).rows;
}

async function meta(key: string): Promise<string | null> {
  const r = await sql("SELECT value FROM meta WHERE key = ?", [key]);
  return r[0] ? String(r[0].value) : null;
}

async function stored(): Promise<Record<string, unknown> | null> {
  const v = await meta("alltime_stats");
  return v === null ? null : (JSON.parse(v) as Record<string, unknown>);
}

/** allTimeStats (skip-rule.ts, the chain walk) over the rows the store holds now. */
async function chainTotals(): Promise<Totals> {
  const rows = await sql(
    `SELECT p.played_at AS playedAt, p.track_id AS trackId, t.duration_ms AS durationMs, p.skipped AS skipped
     FROM plays p LEFT JOIN tracks t ON t.id = p.track_id
     WHERE (p.context_type IS NULL OR p.context_type <> 'backfill')
     ORDER BY p.played_at, p.track_id`,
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

const maxId = async () => Number((await sql("SELECT MAX(id) AS m FROM plays"))[0].m);

/** label -> [skipped, listened_ms] for the real plays the store holds. */
async function verdicts(): Promise<Record<string, [number | null, number | null]>> {
  const out: Record<string, [number | null, number | null]> = {};
  const rows = await sql(
    `SELECT played_at AS playedAt, skipped, listened_ms AS listenedMs FROM plays
     WHERE context_type IS NULL OR context_type <> 'backfill' ORDER BY played_at, track_id`,
  );
  for (const r of rows) {
    const p = F1_PLAYS.find((x) => x.playedAt === String(r.playedAt));
    out[p ? p.label : String(r.playedAt)] = [
      r.skipped === null ? null : Number(r.skipped),
      r.listenedMs === null ? null : Number(r.listenedMs),
    ];
  }
  return out;
}
const expectedVerdicts = (labels: F1Label[] = ALL) =>
  Object.fromEntries(labels.map((l) => [l, [f1Play(l).skipped, f1Play(l).listenedMs]]));

async function ledger(reader: string): Promise<{ calls: number; rows: number }> {
  const r = await sql(
    "SELECT coalesce(sum(calls), 0) AS calls, coalesce(sum(modeled_rows), 0) AS rows FROM usage_ledger WHERE reader = ?",
    [reader],
  );
  return { calls: Number(r[0].calls), rows: Number(r[0].rows) };
}
const settle = () => new Promise((r) => setTimeout(r, 400));

// Two more plays after F1's p7, for the older-build cases. p8: tB ending 297 s after p7, so it
// ran its whole 180 s; p9: tA ending 300 s after p8, its whole 200 s.
const P8 = { trackId: "tB", playedAt: "2026-11-15T10:05:00.000Z", listenedMs: 180000 };
const P9: PlayRecord = { ...f1Record("p6"), playedAt: "2026-11-15T10:10:00.000Z" };
const F1_PLUS_P8: Totals = { ...F1_ALLTIME, plays: 6, durationMs: 1380000 + 180000 };
const F1_PLUS_P8_P9: Totals = { ...F1_ALLTIME, plays: 7, durationMs: 1380000 + 180000 + 200000 };

/** p8 as a build without the column writes it: its own pass ruled `skipped`, listened_ms NULL. */
async function olderBuildInsertsP8(): Promise<void> {
  await sql(
    `INSERT INTO plays (track_id, played_at, context_type, context_uri, ctx_orphan, skipped)
     VALUES (?, ?, NULL, NULL, 0, 0)`,
    [P8.trackId, P8.playedAt],
  );
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("71482 (1): F1 delivered in order, one landed batch per play", () => {
  it("after each batch the stored totals equal allTimeStats over the stored rows; the advance carries batches 2-7", async () => {
    await resetStore();
    await store.recordPlays(recs(["p1"]));
    await settle();
    const afterFirst = await ledger("alltime_recompute");
    for (const l of ALL) {
      if (l !== "p1") await store.recordPlays(recs([l]));
      const s = await stored();
      const chain = await chainTotals();
      console.log(`71482 (1) after ${l}: stored ${JSON.stringify(s)} chain ${JSON.stringify(chain)}`);
      expect(s).not.toBeNull();
      expect(four(s!)).toEqual(chain);
      expect(s!.throughId).toBe(await maxId());
    }
    await settle();
    // No recompute after the first batch: batches 2-7 were carried by the advance alone.
    expect((await ledger("alltime_recompute")).calls).toBe(afterFirst.calls);
    expect(four((await stored())!)).toEqual(F1_ALLTIME);
    expect(await meta("alltime_dirty")).toBeNull();
    // The tail appends were ruled with their insert.
    expect(await verdicts()).toEqual(expectedVerdicts());
  });

  it("all seven in one batch, newest first as Spotify sends them: F1's totals, throughId = max id, no dirty", async () => {
    await resetStore();
    await store.recordPlays(recs([...ALL].reverse()));
    const s = (await stored())!;
    console.log(`71482 (1b) one batch: ${JSON.stringify(s)}`);
    expect(four(s)).toEqual(F1_ALLTIME);
    expect(s.throughId).toBe(await maxId());
    expect(await meta("alltime_dirty")).toBeNull();
    expect(await verdicts()).toEqual(expectedVerdicts());
  });
});

describe("71482 (2): two concurrent recordPlays calls with overlapping batches", () => {
  it("p1-p4 and p3-p7 started together: F1's totals", async () => {
    await resetStore();
    await Promise.all([store.recordPlays(recs(["p1", "p2", "p3", "p4"])), store.recordPlays(recs(["p3", "p4", "p5", "p6", "p7"]))]);
    const s = (await stored())!;
    console.log(`71482 (2) ${JSON.stringify(s)} verdicts ${JSON.stringify(await verdicts())}`);
    expect(four(s)).toEqual(F1_ALLTIME);
    expect(s.throughId).toBe(await maxId());
    expect(await verdicts()).toEqual(expectedVerdicts());
    expect(await meta("alltime_dirty")).toBeNull();
  });

  // Added by lane 71482 (REPORT.md, Binding changes): in case (2) the second call's first new play
  // is p5 (p3 and p4 already landed), whose predecessor in its own batch is right, so a tail append
  // without the predecessor guard still passes there. Here the second call's batch starts at p4,
  // whose predecessor at commit is p3 from the other call: read on an empty store, p4 would be
  // ruled a full 180 s play instead of a 30 s skip.
  it("p1-p3 and p4-p7 started together, in both start orders: F1's totals and values", async () => {
    for (const order of ["first-half first", "second-half first"]) {
      await resetStore();
      const a = () => store.recordPlays(recs(["p1", "p2", "p3"]));
      const b = () => store.recordPlays(recs(["p4", "p5", "p6", "p7"]));
      await Promise.all(order === "first-half first" ? [a(), b()] : [b(), a()]);
      const s = (await stored())!;
      console.log(`71482 (2b) ${order}: ${JSON.stringify(s)} verdicts ${JSON.stringify(await verdicts())}`);
      expect(four(s)).toEqual(F1_ALLTIME);
      expect(await verdicts()).toEqual(expectedVerdicts());
      expect(await meta("alltime_dirty")).toBeNull();
    }
  });
});

describe("71482 (3): the same batch re-sent after it landed", () => {
  it("leaves the totals and throughId unchanged", async () => {
    await resetStore();
    await store.recordPlays(recs(["p1", "p2", "p3"]));
    await store.recordPlays(recs(["p4", "p5", "p6", "p7"]));
    const before = await meta("alltime_stats");
    await store.recordPlays(recs(["p4", "p5", "p6", "p7"]));
    await store.recordPlays(recs(["p7"]));
    const after = await meta("alltime_stats");
    console.log(`71482 (3) before ${before} after ${after}`);
    expect(after).toBe(before);
    expect(four(JSON.parse(after!))).toEqual(F1_ALLTIME);
  });
});

describe("71482 (4): a play an older build inserted with listened_ms NULL", () => {
  it("the next recordPlays fills it, sets then clears dirty, totals = F1's plus that play", async () => {
    await resetStore();
    await store.recordPlays(recs(ALL));
    await olderBuildInsertsP8();
    await settle();
    const from = await ledger("alltime_recompute");
    // The next harvest re-delivers the recently-played window, which holds p8.
    await store.recordPlays([...recs(["p6", "p7"]), { ...f1Record("p4"), playedAt: P8.playedAt }]);
    await settle();
    const ran = (await ledger("alltime_recompute")).calls - from.calls;
    const s = (await stored())!;
    console.log(`71482 (4) totals ${JSON.stringify(s)}; recomputes run ${ran}`);
    expect((await verdicts())[P8.playedAt]).toEqual([0, P8.listenedMs]);
    expect(four(s)).toEqual(F1_PLUS_P8);
    expect(four(s)).toEqual(await chainTotals());
    expect(s.throughId).toBe(await maxId());
    // Set by the pass that filled p8, cleared by the recompute it triggered in the same call.
    expect(ran).toBe(1);
    expect(await meta("alltime_dirty")).toBeNull();
  });

  // Added by lane 71482 (REPORT.md, Binding changes): in case (4) the pass that fills the NULL sets
  // dirty and its recompute heals the totals in the same call, with or without the advance's
  // pending guard. The guard matters when that pass never runs: a call cut off after its batch
  // (here a trigger aborts the fill). Only the guard's dirty flag then tells the next tick, whose
  // window no longer holds p8, to recompute.
  it("a call cut off after its batch: the batch's dirty flag makes the next tick recompute", async () => {
    await resetStore();
    await store.recordPlays(recs(ALL));
    await olderBuildInsertsP8();
    await sql(
      `CREATE TRIGGER lane71482_cutoff BEFORE UPDATE OF listened_ms ON plays
       WHEN OLD.listened_ms IS NULL AND NEW.listened_ms IS NOT NULL
       BEGIN SELECT RAISE(ABORT, 'lane 71482 cut-off'); END`,
    );
    try {
      await expect(store.recordPlays([P9])).rejects.toThrow(/cut-off/);
    } finally {
      await sql("DROP TRIGGER lane71482_cutoff");
    }
    const mid = (await stored())!;
    console.log(`71482 (4b) after the cut-off call: ${JSON.stringify(mid)} dirty ${await meta("alltime_dirty")}`);
    expect(await meta("alltime_dirty")).toBe("1");
    // The next tick's harvest holds p9 only (p8 has left the window).
    await store.recordPlays([P9]);
    const s = (await stored())!;
    console.log(`71482 (4b) after the next tick: ${JSON.stringify(s)}`);
    expect(four(s)).toEqual(F1_PLUS_P8_P9);
    expect(four(s)).toEqual(await chainTotals());
    expect(await meta("alltime_dirty")).toBeNull();
  });
});

describe("71482 (5): the daily heal", () => {
  it("durationMs corrupted by +1000: healed, alltime_drift holds both values, one [alltime] drift line", async () => {
    await resetStore();
    await store.recordPlays(recs(ALL));
    const good = (await stored())!;
    await sql("UPDATE meta SET value = ? WHERE key = 'alltime_stats'", [
      JSON.stringify({ ...good, durationMs: (good.durationMs as number) + 1000 }),
    ]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await store.recomputeAllTimeStats({ heal: true });
    const lines = warn.mock.calls.filter((c) => String(c[0]).startsWith("[alltime] drift"));
    const drift = await meta("alltime_drift");
    console.log(`71482 (5) drift ${drift}`);
    expect(four((await stored())!)).toEqual(F1_ALLTIME);
    expect(drift).not.toBeNull();
    const d = JSON.parse(drift!);
    expect(typeof d.at).toBe("string");
    expect(Number.isNaN(Date.parse(d.at))).toBe(false);
    expect(four(d.stored)).toEqual({ ...F1_ALLTIME, durationMs: 1381000 });
    expect(four(d.recomputed)).toEqual(F1_ALLTIME);
    expect(lines.length).toBe(1);
  });

  it("uncorrupted: no alltime_drift key, no drift line", async () => {
    await resetStore();
    await store.recordPlays(recs(ALL));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await store.recomputeAllTimeStats({ heal: true });
    expect(await meta("alltime_drift")).toBeNull();
    expect(warn.mock.calls.filter((c) => String(c[0]).startsWith("[alltime] drift")).length).toBe(0);
    expect(four((await stored())!)).toEqual(F1_ALLTIME);
  });
});

describe("71482 (6): the recompute reads plays only", () => {
  it("its SQL names no tracks table, its plan is one plays scan, and its modeled rows on F1 equal the plays rows", async () => {
    const src = readFileSync(path.resolve(__dirname, "..", "src", "lib", "db.ts"), "utf8");
    const start = src.indexOf("async function recomputeAllTimeStats(");
    expect(start).toBeGreaterThan(0);
    const body = src.slice(start, src.indexOf("\n}\n", start));
    // The statement itself, a constant beside the function.
    const m = /const ALLTIME_RECOMPUTE_SQL = `([^`]*)`/.exec(src);
    expect(m, "ALLTIME_RECOMPUTE_SQL in db.ts").not.toBeNull();
    const recomputeSql = m![1];
    expect(body).toMatch(/ALLTIME_RECOMPUTE_SQL/);
    expect(recomputeSql).toMatch(/FROM plays/);
    expect(`${body}\n${recomputeSql}`).not.toMatch(/\btracks\b/);

    await resetStore();
    await store.recordPlays(recs(ALL));
    const c = await rawClient();
    await c.batch(f1CatalogSql(), "write");
    // On its own connection, closed after: the plan of a write statement holds the shared one.
    const plan = (await q(`EXPLAIN QUERY PLAN ${recomputeSql}`)).map((r) => String(r.detail));
    console.log(`71482 (6) plan: ${JSON.stringify(plan)}`);
    expect(plan.some((d) => /^SCAN plays\b/.test(d))).toBe(true);
    expect(plan.some((d) => /tracks/.test(d))).toBe(false);

    // [Lane 71600, port to mu/deploy-p4a: main sizes the ledger's charges by the daily pass's exact
    // row count (countPlaysRows, lane 70198), which this line lacks. Its store size is the counted
    // plays (alltime_stats.plays, 5 on F1), and the recompute charges one row per counted play
    // of the totals it wrote, once: 5 (10 under the old chain scan's two rows a play).]
    const playsRows = Number((await sql("SELECT COUNT(*) AS n FROM plays"))[0].n);
    expect(playsRows).toBe(8);
    await settle();
    const from = await ledger("alltime_recompute");
    const stats = await store.recomputeAllTimeStats();
    await settle();
    const now = await ledger("alltime_recompute");
    console.log(`71482 (6) charged ${now.rows - from.rows} rows in ${now.calls - from.calls} call(s); plays rows ${playsRows}`);
    expect({ calls: now.calls - from.calls, rows: now.rows - from.rows }).toEqual({ calls: 1, rows: F1_ALLTIME.plays });
    expect(stats).toEqual(F1_ALLTIME);
  });
});

describe("71482: getAllTimeStats ignores throughId; verify-derived is green on F1", () => {
  it("the reader answers the four fields only", async () => {
    await resetStore();
    await store.recordPlays(recs(ALL));
    expect((await stored())!.throughId).toBe(await maxId());
    expect(await store.getAllTimeStats()).toEqual(F1_ALLTIME);
  });

  it("scripts/verify-derived.mjs: alltime_stats, listened_ms and listened_ms_sum OK, exit 0", async () => {
    await resetStore();
    await store.recordPlays(recs(ALL));
    const c = await rawClient();
    await c.batch(f1CatalogSql(), "write");
    const r = runScript("verify-derived.mjs", [], { db: false });
    console.log(`71482 verify-derived:\n${r.out}`);
    for (const name of ["alltime_stats", "listened_ms", "listened_ms_sum"]) {
      expect(verifyLine(r.out, name), r.out).toMatch(new RegExp(`^${name}\\s+OK`));
    }
    expect(r.status, r.out).toBe(0);
  });
});
