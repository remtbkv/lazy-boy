// Lane 71801, audit 71800 finding 2: the guarded UPDATE's predecessor lookup, in db.ts
// recomputeSkipFlags and in scripts/fill-listened-ms.mjs (GUARDED_UPDATE_SQL), wrote the chain order
// as `q.played_at < x OR (q.played_at = x AND q.track_id < y)`. SQLite cannot turn that OR into a
// range: without statistics it walks idx_plays_played_at from the newest play back to the row (the
// fill over 23,000 plays took 153,111 ms on libSQL, lane 71800's out/plan-libsql.out), and with
// ANALYZE it unions two index searches and sorts every older play. Stating the bound the OR implies
// (`q.played_at <= x AND (...)`) gives a range search on both plans and selects the same rows.
import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { useUserFiles } from "./isolation/user-dbs";
import { plans, raw, scansPlays, seed, tail, tap } from "./lane71801-store-plans";

let dir = "";
beforeAll(() => {
  dir = useUserFiles();
});

const walks = (plan: string[]) => plan.filter((l) => l === "MULTI-INDEX OR" || scansPlays(l));

describe("71800-2: ruling a pending play reads its neighbors, not the whole chain", () => {
  it("db.ts: the skip pass's guarded UPDATE, with and without ANALYZE", async () => {
    const store = await seed(dir, "g1", "180000");
    await store.recordPlays([tail(0)]);
    // A late play: listed after tail(8) landed, stamped between tail(0) and tail(8).
    await store.recordPlays([tail(0), tail(8)]);
    const sent = tap("g1");
    expect(await store.recordPlays([tail(0), tail(4), tail(8)])).toBe(1);
    const guarded = sent.filter(
      (s) => /^\s*UPDATE plays SET/.test(s.sql) && s.sql.includes("ORDER BY q.played_at DESC, q.track_id DESC LIMIT 1"),
    );
    expect(guarded.length).toBeGreaterThan(0);
    const bad: string[] = [];
    for (const analyze of [false, true]) {
      for (const s of await plans(dir, "g1", guarded, analyze)) {
        console.log(`[71801 F2 db.ts] ${analyze ? "with" : "without"} ANALYZE: ${s.plan.join(" | ")}`);
        if (walks(s.plan).length > 0) bad.push(`${analyze ? "ANALYZE" : "no stats"}: ${walks(s.plan).join(" | ")}`);
      }
    }
    expect(bad).toEqual([]);
  }, 120_000);

  it("scripts/fill-listened-ms.mjs: GUARDED_UPDATE_SQL, with and without ANALYZE, on the newest and a middle play", async () => {
    const src = readFileSync(path.resolve(__dirname, "../scripts/fill-listened-ms.mjs"), "utf8");
    const sql = src.match(/const GUARDED_UPDATE_SQL = `([\s\S]*?)`;/)![1];
    await seed(dir, "g2", "NULL");
    const c = raw(dir, "g2");
    const at = async (id: number) =>
      (await c.execute({ sql: "SELECT played_at AS a FROM plays WHERE id = ?", args: [id] })).rows[0].a as string;
    // Seeded ids: 1..1000 catalog, 1001..5000 real plays oldest first. Args as the fill sends them:
    // value, id, stored value, duration, the predecessor's played_at.
    const stmts = [
      { sql, args: [180000, 5000, null, 200000, await at(4999)] },
      { sql, args: [180000, 3000, null, 200000, await at(2999)] },
    ];
    c.close();
    const bad: string[] = [];
    for (const analyze of [false, true]) {
      for (const s of await plans(dir, "g2", stmts, analyze)) {
        console.log(`[71801 F2 fill] ${analyze ? "with" : "without"} ANALYZE: ${s.plan.join(" | ")}`);
        if (walks(s.plan).length > 0) bad.push(`${analyze ? "ANALYZE" : "no stats"}: ${walks(s.plan).join(" | ")}`);
      }
    }
    expect(bad).toEqual([]);
  }, 120_000);
});
