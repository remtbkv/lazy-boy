// Lane 71801, audit 71800 finding 1: the skip pass (db.ts recomputeSkipFlags) sent one write batch
// holding one guarded UPDATE per pending play. After user schema step 2 adds plays.listened_ms (NULL,
// which is pending, on every existing row) and before the fill runs, the first harvest's pass held
// every real play: about 23,000 statements in one request for Rem's store, re-sent by store-fetch's
// retry ladder and by every later harvest. The pass now writes in batches of at most 500 statements.
//
// Known answers, on lane 71800's seed: 4,000 real plays three minutes apart, every song 200 s, plus
// 1,000 catalog rows. Each play's run is the gap from its predecessor capped at the song: 180,000 ms
// (not a skip: 90% of the song); the first play has no predecessor and a tail play at Dec 19 follows
// an idle stretch, so both run in full (200,000 ms). SUM over real plays after one tail play:
// 200,000 + 3,999 x 180,000 + 200,000 = 720,220,000.
import type { Client, InStatement } from "@libsql/client";
import { beforeAll, describe, expect, it } from "vitest";
import { useUserFiles } from "./isolation/user-dbs";
import { raw, seed, tail, tap } from "./lane71801-store-plans";

let dir = "";
beforeAll(() => {
  dir = useUserFiles();
});

async function realTotals(db: string): Promise<{ pending: number; sum: number; skips: number }> {
  const c = raw(dir, db);
  try {
    const r = await c.execute(`SELECT
        SUM(CASE WHEN listened_ms IS NULL OR skipped IS NULL THEN 1 ELSE 0 END) AS pending,
        SUM(listened_ms) AS sum, SUM(skipped) AS skips
      FROM plays WHERE context_type IS NULL OR context_type <> 'backfill'`);
    return { pending: Number(r.rows[0].pending), sum: Number(r.rows[0].sum), skips: Number(r.rows[0].skips) };
  } finally {
    c.close();
  }
}

// The pass's guarded UPDATE (one row by id); the insert batch's successor re-open has no `id = ?`.
const passSql = (sql: string) => /^\s*UPDATE plays SET [\s\S]*WHERE id = \? AND/.test(sql);
const isPassUpdate = (s: InStatement) => passSql(typeof s === "string" ? s : s.sql);

describe("71800-1: the skip pass's write batches are bounded", () => {
  it("after schema step 2 without the fill, no write batch the pass sends holds more than 500 statements, and every play is ruled right", async () => {
    const store = await seed(dir, "c2", "NULL");
    const sent = tap("c2");
    const t0 = Date.now();
    expect(await store.recordPlays([tail(0)])).toBe(1);
    const ms = Date.now() - t0;
    const sizes = new Map<number, { n: number; updates: number }>();
    for (const s of sent) {
      if (!s.kind.startsWith("batch:write")) continue;
      const cur = sizes.get(s.call) ?? { n: 0, updates: 0 };
      cur.n += 1;
      if (passSql(s.sql)) cur.updates += 1;
      sizes.set(s.call, cur);
    }
    const passBatches = [...sizes.values()].filter((b) => b.updates > 0);
    const largest = Math.max(...[...sizes.values()].map((b) => b.n));
    console.log(
      `[71801 F1] 4000 real plays pending: ${passBatches.length} pass batches, largest write batch ${largest} statements; the harvest took ${ms} ms`,
    );
    expect(largest).toBeLessThanOrEqual(500);
    // The tail play is ruled in its own insert (its predecessor is the stored newest play); the pass
    // rules the 4,000 seeded ones.
    expect(passBatches.reduce((a, b) => a + b.updates, 0)).toBe(4000);
    expect(await realTotals("c2")).toEqual({ pending: 0, sum: 720_220_000, skips: 0 });
  }, 300_000);

  it("a pass cut between two batches keeps what the first committed and the next harvest finishes the rest", async () => {
    const store = await seed(dir, "c3", "NULL");
    const clients = (globalThis as unknown as { __lbUserClients: Map<string, Client> }).__lbUserClients;
    const c = clients.get("c3") as Client;
    const batch = c.batch.bind(c);
    let passBatches = 0;
    let firstChunk = 0;
    (c as { batch: unknown }).batch = (ss: InStatement[], mode?: Parameters<Client["batch"]>[1]) => {
      if (mode === "write" && ss.some(isPassUpdate)) {
        passBatches += 1;
        if (passBatches === 1) firstChunk = ss.filter(isPassUpdate).length;
        if (passBatches === 2) return Promise.reject(new Error("cut between batches"));
      }
      return batch(ss, mode);
    };
    await expect(store.recordPlays([tail(0)])).rejects.toThrow("cut between batches");
    (c as { batch: unknown }).batch = batch;
    expect(firstChunk).toBeGreaterThan(0);
    expect(firstChunk).toBeLessThan(4000);
    // The tail play (ruled in its insert) and the first batch's plays are ruled; the rest stay pending.
    expect((await realTotals("c3")).pending).toBe(4000 - firstChunk);
    // The next harvest lands a play 4 minutes after tail(0) (its run capped at the song) and its pass
    // rules everything left.
    expect(await store.recordPlays([tail(0), tail(4)])).toBe(1);
    expect(await realTotals("c3")).toEqual({ pending: 0, sum: 720_220_000 + 200_000, skips: 0 });
  }, 300_000);
});
