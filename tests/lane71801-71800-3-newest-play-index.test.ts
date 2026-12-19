// Lane 71801, audit 71800 finding 3: recordPlays' read of the newest stored real play (the predecessor
// of a tail append, in the read batch every harvest sends, a harvest that lands nothing included) was
// planned `SCAN p | USE TEMP B-TREE FOR ORDER BY` with and without ANALYZE: every plays row read and
// sorted on each harvest (about 30,440 rows for Rem's store, ~150 harvests a day). Naming
// idx_plays_played_at makes it a backward walk of the index that stops at the newest tie group.
import { beforeAll, describe, expect, it } from "vitest";
import { useUserFiles } from "./isolation/user-dbs";
import { plans, raw, seed, tail, tap } from "./lane71801-store-plans";

let dir = "";
beforeAll(() => {
  dir = useUserFiles();
});

describe("71800-3: a harvest's statements scan no table whole", () => {
  it("a harvest that lands one play at the tail, and one that lands nothing", async () => {
    const store = await seed(dir, "n1", "180000");
    await store.recordPlays([tail(0)]); // settles the totals and the segment rows once
    const sent = tap("n1");
    expect(await store.recordPlays([tail(0), tail(4)])).toBe(1);
    const landed = sent.length;
    expect(await store.recordPlays([tail(0), tail(4)])).toBe(0);
    const full = (await plans(dir, "n1", sent)).filter((s) => s.plan.some((l) => /^SCAN (p|plays)$/.test(l)));
    console.log(`[71801 F3] statements: ${landed} for the landed harvest, ${sent.length - landed} for the steady one`);
    for (const s of full) console.log(`[71801 F3] full scan: ${s.kind}: ${s.sql.slice(0, 160)} | ${s.plan.join(" | ")}`);
    expect(full.map((s) => s.sql.slice(0, 80))).toEqual([]);
  }, 120_000);

  it("the newest real play is the same answer: ties broken on track_id, catalog rows never counted", async () => {
    const store = await seed(dir, "n2", "180000", 10, 5);
    // Two plays sharing the newest stamp: the newest in the chain is the larger track_id (t9 > t10).
    const at = new Date(Date.UTC(2026, 11, 19, 7, 0)).toISOString();
    const pair = [
      { ...tail(0), trackId: "t10", uri: "u10" },
      { ...tail(0), trackId: "t9", uri: "u9" },
    ];
    expect(await store.recordPlays(pair)).toBe(2);
    // The read as recordPlays sends it, captured from a harvest that lands nothing.
    const sent = tap("n2");
    expect(await store.recordPlays(pair)).toBe(0);
    const read = sent.find((s) => /FROM plays p\b/.test(s.sql) && s.sql.includes("ORDER BY p.played_at DESC, p.track_id DESC LIMIT 1"));
    expect(read).toBeDefined();
    const c = raw(dir, "n2");
    try {
      // A catalog row stamped later than every real play must not count as the newest.
      await c.execute({
        sql: "INSERT INTO plays (track_id, played_at, context_type, skipped, ctx_orphan) VALUES ('b99', '2027-01-01T00:00:00.000Z', 'backfill', 0, 0)",
        args: [],
      });
      const r = await c.execute({ sql: read!.sql, args: read!.args as never });
      expect(r.rows.map((x) => ({ ...x }))).toEqual([{ playedAt: at, trackId: "t9" }]);
    } finally {
      c.close();
    }
  }, 120_000);
});
