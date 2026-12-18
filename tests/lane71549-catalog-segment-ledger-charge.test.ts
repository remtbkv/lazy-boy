// Lane 71549, finding 71525-1 (P3): the catalog segment's ledger charge. Since lane 71525 (90b89a94) the
// catalog's rebuild walks the partial index idx_plays_catalog, so it reads the catalog rows only, but
// readHistorySegment still charged it a scan of every plays row: historySegmentRebuildRows(max(the store's
// plays, returned), returned). The fix charges the catalog as a month is charged, at its seg_seq n (its stored
// rows, skipped ones included) plus the two probes per returned row.
//
// The store is known by construction: 1,000 plays in November 2026, 100 of them catalog rows (context_type
// 'backfill'), 50 of those skipped; meta plays_rows = 1,000 (the size the linear charges read). So the
// catalog's n is 100 and it returns 50 rows: 100 + 2 x 50 = 200, where the scan charge read 1,000 + 2 x 50 =
// 1,100. November's month (900 rows, 300 skipped, 600 returned) is the control: 900 + 2 x 600 = 2,100 before
// and after. Each charge is fire-and-forget (afterResponse runs at once outside a request), so each case waits
// for the reader's call count to move.
import { beforeAll, describe, expect, it } from "vitest";
import { ledgerAdd } from "@/lib/db";
import { historySegmentRebuildRows } from "@/lib/read-costs";
import { ownerStore } from "./owner-store";
import { q, store } from "./lane8111-helpers";

const owner = ownerStore();
const PLAYS = 1000;
const CATALOG = 100;
const CATALOG_SKIPPED = 50;
const MONTH = PLAYS - CATALOG;
const MONTH_SKIPPED = 300;

async function seed() {
  await owner.getLastSync(); // the open builds the schema
  const stmts: { sql: string; args: (string | number | null)[] }[] = [];
  const add = (sql: string, args: (string | number | null)[]) => void stmts.push({ sql, args });
  const id = (i: number) => `t${String(i).padStart(3, "0")}`;
  for (let i = 0; i < 200; i++)
    add("INSERT INTO tracks (id, name, artist, uri, duration_ms) VALUES (?,?,?,?,?)", [
      id(i), `S${i}`, `A${i % 50}`, `spotify:track:${id(i)}`, 200_000,
    ]);
  const base = Date.parse("2026-11-01T00:00:00.000Z");
  for (let i = 0; i < PLAYS; i++) {
    // i % 10 === 5 is a catalog row; i % 20 === 15 of those is skipped. Of the rest, i % 10 <= 2 is skipped.
    const backfill = i % 10 === 5;
    const skipped = backfill ? (i % 20 === 15 ? 1 : 0) : i % 10 <= 2 ? 1 : 0;
    add("INSERT INTO plays (track_id, played_at, context_type, context_uri, skipped, ctx_orphan) VALUES (?,?,?,?,?,0)", [
      id(i % 200), new Date(base + i * 36 * 60_000).toISOString(), backfill ? "backfill" : null, null, skipped,
    ]);
  }
  add("INSERT OR REPLACE INTO meta (key, value) VALUES ('plays_rows', ?)", [String(PLAYS)]);
  const c = store();
  await c.batch(stmts, "write");
  c.close();
}

async function ledger(reader: string): Promise<{ calls: number; rows: number }> {
  const r = await q(
    "SELECT coalesce(sum(calls), 0) AS calls, coalesce(sum(modeled_rows), 0) AS rows FROM usage_ledger WHERE reader = ?",
    [reader],
  );
  return { calls: Number(r[0].calls), rows: Number(r[0].rows) };
}

/** Wait up to 2 s for the reader's call count to move past `from`; the rows charged since. */
async function chargedSince(reader: string, from: { calls: number; rows: number }) {
  for (let i = 0; i < 100; i++) {
    const now = await ledger(reader);
    if (now.calls > from.calls) return { calls: now.calls - from.calls, rows: now.rows - from.rows };
    await new Promise((r) => setTimeout(r, 20));
  }
  return { calls: 0, rows: 0 };
}

/** One uncached rebuild of `segment`: its body's n and returned rows, and what history_segment was charged. */
async function rebuild(segment: string) {
  const from = await ledger("history_segment");
  const body = await owner.readHistorySegment(segment);
  if (!body) throw new Error(`no body for ${segment}`);
  const charged = await chargedSince("history_segment", from);
  return { n: body.n, returned: body.plays.length, charged };
}

const n = async (sql: string) => Number((await q(sql))[0].n);

beforeAll(async () => {
  await seed();
  await ledgerAdd("lane71549_open", 0); // opens the telemetry schema (usage_ledger) on the shared file
  expect(await n("SELECT COUNT(*) AS n FROM plays")).toBe(PLAYS);
  expect(await n("SELECT COUNT(*) AS n FROM plays WHERE context_type = 'backfill'")).toBe(CATALOG);
  expect(await n("SELECT COUNT(*) AS n FROM plays WHERE context_type = 'backfill' AND skipped = 1")).toBe(CATALOG_SKIPPED);
  expect(await n("SELECT COUNT(*) AS n FROM plays WHERE context_type IS NULL AND skipped = 1")).toBe(MONTH_SKIPPED);
  const m = await owner.getHistoryManifest(); // seeds the seg_seq rows
  expect(m.segments.map(([s, , count]) => [s, count]).sort()).toEqual([["2026-11", MONTH], ["catalog", CATALOG]]);
});

describe("71525-1: the catalog segment's rebuild is charged its stored rows, not every play", () => {
  it("the catalog charges its seg_seq n (100) plus two probes per returned row (50): 200, not 1,100", async () => {
    const got = await rebuild("catalog");
    console.log(`catalog: n ${got.n}, returned ${got.returned}, history_segment charged ${got.charged.rows} in ${got.charged.calls} call(s)`);
    expect([got.n, got.returned]).toEqual([CATALOG, CATALOG - CATALOG_SKIPPED]);
    expect(got.charged).toEqual({ calls: 1, rows: historySegmentRebuildRows(CATALOG, CATALOG - CATALOG_SKIPPED) });
    expect(got.charged.rows).toBe(200);
  });
  it("a month's charge is unchanged: its n (900) plus two probes per returned row (600), 2,100", async () => {
    const got = await rebuild("2026-11");
    console.log(`2026-11: n ${got.n}, returned ${got.returned}, history_segment charged ${got.charged.rows} in ${got.charged.calls} call(s)`);
    expect([got.n, got.returned]).toEqual([MONTH, MONTH - MONTH_SKIPPED]);
    expect(got.charged).toEqual({ calls: 1, rows: 2100 });
  });
});
