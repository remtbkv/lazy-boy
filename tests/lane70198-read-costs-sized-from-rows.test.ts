// Lane 70198 (findings 70146-1 and 70146-5, from audit lane 70146's
// tests/lane70146-read-costs.test.ts rows 70146-1, 70146-1b and 70146-5). What the linear read
// paths charge the usage ledger, on a store whose sizes are known by construction:
//   plays 1,000 (300 skipped, 50 backfill, 750 with a context), tracks 210, contexts 20.
// 70146-1: every linear reader was sized off the cached all-time play count (650 here: skips
// and backfill left out), though each scan reads every plays row; history_payload was sized
// off the 700 rows left after NOT_SKIPPED. 70146-5: search_fallback charged the Aug 6
// calibration's tracks count (15,019) for a query whose plan walks plays newest first with a
// tracks probe per play. The rows each plan reads here were measured by the audit (sqlite3
// `.scanstats on`): contexts pass 1,750, history payload 2,400, LIKE fallback with no match
// 1,700. Each charge is fire-and-forget (afterResponse runs at once outside a request), so
// each row waits for the reader's call count to move.
import { beforeAll, describe, expect, it } from "vitest";
import { ledgerAdd } from "@/lib/db";
import {
  allTimeListRebuildRows,
  contextsFullPassRows,
  historyPayloadRebuildRows,
  searchHistoryLikeRows,
} from "@/lib/read-costs";
import { ownerStore } from "./owner-store";
import { q, store } from "./lane8111-helpers";

const owner = ownerStore();
const PLAYS = 1000;
const SKIPPED = 300;
const BACKFILL = 50;
const CONTEXTED = 750;

async function seed() {
  await owner.getLastSync(); // the open builds the schema
  const stmts: { sql: string; args: (string | number | null)[] }[] = [];
  const add = (sql: string, args: (string | number | null)[]) => void stmts.push({ sql, args });
  const id = (i: number) => `t${String(i).padStart(3, "0")}`;
  const track = "INSERT INTO tracks (id, name, artist, uri, duration_ms) VALUES (?,?,?,?,?)";
  for (let i = 0; i < 200; i++) add(track, [id(i), `S${i}`, `A${i % 50}`, `spotify:track:${id(i)}`, 200_000]);
  for (let i = 0; i < 10; i++) add(track, [`d${i}`, `S${i}`, `A${i % 50}`, `spotify:track:d${i}`, 200_000]);
  for (let i = 0; i < 10; i++) {
    add("INSERT INTO contexts (uri, name, type) VALUES (?,?,?)", [`spotify:playlist:PL${i}`, `PL ${i}`, "playlist"]);
    add("INSERT INTO contexts (uri, name, type) VALUES (?,?,?)", [`spotify:album:AL${i}`, null, "album"]);
  }
  const base = Date.parse("2026-11-01T00:00:00.000Z");
  for (let i = 0; i < PLAYS; i++) {
    const backfill = i % 20 === 5;
    const skipped = i % 10 <= 2 ? 1 : 0;
    const ctxUri = backfill ? null : i % 5 === 4 ? null : i % 2 === 0 ? `spotify:playlist:PL${i % 10}` : `spotify:album:AL${i % 10}`;
    const ctxType = backfill ? "backfill" : ctxUri === null ? null : ctxUri.includes("playlist") ? "playlist" : "album";
    add("INSERT INTO plays (track_id, played_at, context_type, context_uri, skipped, ctx_orphan) VALUES (?,?,?,?,?,0)", [
      id(i % 200), new Date(base + i * 36 * 60_000).toISOString(), ctxType, ctxUri, skipped,
    ]);
  }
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

const n = async (sql: string) => Number((await q(sql))[0].n);

beforeAll(async () => {
  await seed();
  await ledgerAdd("lane70198_open", 0); // opens the telemetry schema (usage_ledger) on the shared file
  expect(await n("SELECT COUNT(*) AS n FROM plays")).toBe(PLAYS);
  expect(await n("SELECT COUNT(*) AS n FROM plays WHERE skipped = 1")).toBe(SKIPPED);
  expect(await n("SELECT COUNT(*) AS n FROM plays WHERE context_type = 'backfill'")).toBe(BACKFILL);
  expect(await n("SELECT COUNT(*) AS n FROM plays WHERE context_uri IS NOT NULL")).toBe(CONTEXTED);
  // The cached all-time totals: 650 plays (1,000 rows less 300 skips and 50 backfill). Main
  // sized every linear reader off this number.
  const stats = await owner.recomputeAllTimeStats();
  expect(stats.plays).toBe(PLAYS - SKIPPED - BACKFILL);
});

describe("70146-1: the linear readers are sized off the plays table's rows, skipped and backfill included", () => {
  it("contexts_full_pass: SCAN p 1,000 + contexts probe 750, plus the daily row count's 1,000", async () => {
    const from = await ledger("contexts_full_pass");
    await owner.unresolvedContextUris();
    const got = await chargedSince("contexts_full_pass", from);
    console.log(`contexts_full_pass charged ${got.rows}; the pass's plan reads 1,750, the count reads 1,000`);
    expect(got.rows).toBe(contextsFullPassRows(PLAYS, CONTEXTED) + PLAYS);
  });
  it("alltime_list: 3.5 x the 1,000 plays rows the full scan reads", async () => {
    const from = await ledger("alltime_list");
    await owner.getAllTimePlays(100);
    const got = await chargedSince("alltime_list", from);
    console.log(`alltime_list charged ${got.rows}, the model at the scanned size ${allTimeListRebuildRows(PLAYS)}`);
    expect(got.rows).toBe(allTimeListRebuildRows(PLAYS));
  });
});

describe("70146-1b: history_payload is sized off the rows its scan reads", () => {
  it("1,000 scanned + 2 probes x 700 returned = 2,400, the fixture plan", async () => {
    const from = await ledger("history_payload");
    const index = await owner.getHistoryIndex(null);
    const got = await chargedSince("history_payload", from);
    console.log(`history_payload charged ${got.rows}; the plan reads 2,400`);
    expect(index.plays.length).toBe(PLAYS - SKIPPED);
    expect(got.rows).toBe(historyPayloadRebuildRows(PLAYS, PLAYS - SKIPPED));
    expect(got.rows).toBe(2400);
  });
});

describe("control: the empty-query branch is the bounded head read and charges nothing", () => {
  it("searchHistory('') leaves search_fallback where it was", async () => {
    const from = await ledger("search_fallback");
    const rows = await owner.searchHistory("", 5);
    await new Promise((r) => setTimeout(r, 400));
    const now = await ledger("search_fallback");
    console.log(`searchHistory("", 5) returned ${rows.length}; search_fallback calls ${from.calls} -> ${now.calls}`);
    expect(rows.length).toBe(5);
    expect(now).toEqual(from);
  });
});
