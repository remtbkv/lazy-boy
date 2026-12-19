// Lane 71490, finding 71489-2 (db.ts half): three of lane 71489's mutant survivors (seed 71489) hid behavior main
// gets right and no test pinned. Each case below is a known answer on the real throwaway store (tests/setup.ts)
// that the named mutant turns red; main's code passes it.
//  - survivor 7, db.ts recordPlays `if (dirty.rows.length > 0) await recomputeAllTimeStats(u);` as `>= 0`: every
//    empty sync tick would recompute the totals, one scan of every plays row at the sync's 2-minute cadence.
//  - survivor 9, the cross-month successor bump's `(s.context_type IS NULL OR s.context_type <> 'backfill')` as AND:
//    the batch would never move the re-opened successor's month when it differs from the insert's, so a call cut
//    off before its skip pass serves that month changed at an unchanged version.
//  - survivor 15, getHistoryManifest's `(key >= 'seg_seq:' AND key < 'seg_seq;')` as OR: the manifest would read
//    every meta row instead of the seg_seq range and two keys.
// The store client is wrapped (as tests/lane71492-p2-write-path-races.test.ts does) to record each statement's
// text and, for the manifest read, the keys it returned. A cut-off call is a SQLite trigger that aborts the skip
// pass's fill (as lane 71492's suite does).
import { afterEach, describe, expect, it, vi } from "vitest";

type Stmt = string | { sql: string };
const sqlOf = (s: unknown) => (typeof s === "string" ? s : String((s as Stmt & { sql: string }).sql));
let recording: string[] | null = null;
let manifestKeys: string[][] = [];
vi.mock("@libsql/client", async (orig) => {
  const real = (await orig()) as typeof import("@libsql/client");
  return {
    ...real,
    createClient: (cfg: Parameters<typeof real.createClient>[0]) => {
      const c = real.createClient(cfg);
      const batch = c.batch.bind(c);
      const execute = c.execute.bind(c);
      c.execute = (async (stmt: Parameters<typeof execute>[0], args?: unknown) => {
        const text = sqlOf(stmt);
        recording?.push(text);
        const res = await (execute as (a: unknown, b?: unknown) => ReturnType<typeof execute>)(stmt, args);
        if (text.includes("key >= 'seg_seq:'")) manifestKeys.push(res.rows.map((r) => String(r.key)));
        return res;
      }) as typeof c.execute;
      c.batch = (async (stmts: Parameters<typeof batch>[0], mode?: Parameters<typeof batch>[1]) => {
        for (const s of stmts) recording?.push(sqlOf(s));
        return batch(stmts, mode);
      }) as typeof c.batch;
      return c;
    },
  };
});

import { ownerStore } from "./owner-store";
import { play, rawClient, resetStore } from "./adversarial/helpers";

const store = ownerStore();

async function sql(text: string, args: (string | number | null)[] = []) {
  const c = await rawClient();
  return (await c.execute({ sql: text, args })).rows;
}
async function meta(key: string): Promise<string | null> {
  const r = await sql("SELECT value FROM meta WHERE key = ?", [key]);
  return r[0] ? String(r[0].value) : null;
}
const segV = async (seg: string) => (JSON.parse((await meta(`seg_seq:${seg}`)) ?? "null") as { v: number } | null)?.v ?? null;

afterEach(() => {
  recording = null;
  manifestKeys = [];
});

describe("71489-2 survivor 7: a clean empty tick does not recompute the all-time totals", () => {
  it("with alltime_dirty clear, recordPlays([]) leaves alltime_stats byte-equal and reads no plays row", async () => {
    await resetStore();
    await store.recordPlays([play("tA", "2026-11-10T10:00:00.000Z", 200_000)]);
    await store.recordPlays([play("tB", "2026-11-10T10:05:00.000Z", 180_000)]);
    expect(await meta("alltime_dirty")).toBeNull();
    // A marker the recompute would overwrite: the stored totals off by 1,000 ms, throughId kept.
    const good = JSON.parse((await meta("alltime_stats"))!) as Record<string, number>;
    const marked = JSON.stringify({ ...good, durationMs: good.durationMs + 1000 });
    await sql("UPDATE meta SET value = ? WHERE key = 'alltime_stats'", [marked]);
    recording = [];
    await store.recordPlays([]);
    const ran = recording;
    recording = null;
    console.log(`71489-2 survivor 7: statements ${JSON.stringify(ran.map((s) => s.slice(0, 60)))}`);
    expect(await meta("alltime_stats")).toBe(marked);
    expect(ran.filter((s) => /\bFROM plays\b/.test(s))).toEqual([]);
  });

  // [Lane 71601's port onto mu/deploy-p4a: an empty recordPlays sends no statement on this line (open.test.ts T8),
  // so the control's tick is an unchanged harvest (tB re-sent), which reads the flag with its diff reads.]
  it("(control) with alltime_dirty set, an unchanged tick recomputes and clears the flag", async () => {
    await resetStore();
    await store.recordPlays([play("tA", "2026-11-10T10:00:00.000Z", 200_000)]);
    await store.recordPlays([play("tB", "2026-11-10T10:05:00.000Z", 180_000)]);
    const good = await meta("alltime_stats");
    const o = JSON.parse(good!) as Record<string, number>;
    await sql("UPDATE meta SET value = ? WHERE key = 'alltime_stats'", [JSON.stringify({ ...o, durationMs: o.durationMs + 1000 })]);
    await sql("INSERT INTO meta (key, value) VALUES ('alltime_dirty', '1') ON CONFLICT(key) DO UPDATE SET value = '1'");
    await store.recordPlays([play("tB", "2026-11-10T10:05:00.000Z", 180_000)]);
    expect(await meta("alltime_stats")).toBe(good);
    expect(await meta("alltime_dirty")).toBeNull();
  });
});

const CUTOFF = `CREATE TRIGGER lane71490_cutoff BEFORE UPDATE OF listened_ms ON plays
  WHEN OLD.listened_ms IS NULL AND NEW.listened_ms IS NOT NULL
  BEGIN SELECT RAISE(ABORT, 'lane 71490 cut-off'); END`;

describe("71489-2 survivor 9: a late insert's batch moves its successor's month when that month is another", () => {
  it("a recordPlays cut off after its batch, before its skip pass, has already moved the successor's month", async () => {
    await resetStore();
    // X ends Oct 31 23:58 UTC, Y ends Nov 1 00:02 UTC. G (tB) ends Oct 31 23:59:30 and lands late: Y's predecessor
    // is now G, so the batch re-opens Y, whose segment (2026-11) is not the insert's (2026-10).
    await store.recordPlays([play("tA", "2026-10-31T23:58:00.000Z", 200_000)]);
    await store.recordPlays([play("tA", "2026-11-01T00:02:00.000Z", 200_000)]);
    const octBefore = await segV("2026-10");
    const novBefore = await segV("2026-11");
    expect(novBefore).not.toBeNull();
    await sql(CUTOFF);
    let error = "";
    try {
      await store.recordPlays([play("tB", "2026-10-31T23:59:30.000Z", 180_000)]);
    } catch (e) {
      error = String(e);
    } finally {
      await sql("DROP TRIGGER lane71490_cutoff");
    }
    const y = await sql("SELECT skipped, listened_ms AS ms FROM plays WHERE played_at = '2026-11-01T00:02:00.000Z'");
    console.log(
      `71489-2 survivor 9: ${error || "no error"}; 2026-10 v ${octBefore} -> ${await segV("2026-10")}; ` +
        `2026-11 v ${novBefore} -> ${await segV("2026-11")}; Y ${JSON.stringify(y[0])}`,
    );
    expect(error).toContain("cut-off");
    // The pass never ran: Y is still re-opened.
    expect(y[0].skipped).toBeNull();
    expect(y[0].ms).toBeNull();
    // The insert's own month moves (by the count step at least; it read 2 -> 4 here, which this case does not
    // pin); the successor's month moves once, by the batch's successor bump.
    expect(await segV("2026-10")).toBeGreaterThan(octBefore!);
    expect(await segV("2026-11")).toBe(novBefore! + 1);
  });
});

describe("71489-2 survivor 15: the manifest reads the seg_seq range and two keys, no other meta row", () => {
  it("with unrelated meta rows on either side of the range, the manifest's read returns none of them", async () => {
    await resetStore();
    await store.recordPlays([play("tA", "2026-10-31T23:58:00.000Z", 200_000)]);
    await store.recordPlays([play("tA", "2026-11-01T00:02:00.000Z", 200_000)]);
    // Keys sorting below and above the range ('seg_seq;' is the first key after every 'seg_seq:' key).
    await sql("INSERT INTO meta (key, value) VALUES ('aaa_lane71490', 'x'), ('zzz_lane71490', 'y')");
    manifestKeys = [];
    const m = await store.getHistoryManifest();
    console.log(`71489-2 survivor 15: manifest ${JSON.stringify(m)}; rows read ${JSON.stringify(manifestKeys)}`);
    expect(m.segments.map((s) => s[0])).toEqual(["2026-11", "2026-10"]);
    expect(manifestKeys).toHaveLength(1);
    expect(manifestKeys[0].every((k) => k.startsWith("seg_seq:") || k === "store_epoch" || k === "seg_seq_through")).toBe(true);
    expect([...manifestKeys[0]].sort()).toEqual(["seg_seq:2026-10", "seg_seq:2026-11", "seg_seq_through", "store_epoch"]);
  });
});
