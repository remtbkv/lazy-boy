// Lane 70713 (hand mutants over db.ts's store sizing, since c3bd014c). What modeledPlaysCount and
// countPlaysRows promise, each row red on one surviving mutant and green at main:
//   - the size memo is per (uid, db_name), answers for STORE_SIZE_MEMO_MS (60 s) and no longer:
//     a lookup inside the minute does not read meta again, one at exactly 60 s does;
//   - a counted `plays_rows` wins over the all-time play count, which is used only when
//     `plays_rows` is absent and above 0;
//   - the daily count refreshes the memo with what it counted;
//   - a failed size read keeps the calibration default and memoizes nothing;
//   - a failed count charges the pass at the modeled size, contexted share from the calibration.
// Store: 100 plays rows (30 skipped, 80 with a context), so alltime_stats.plays is 70. The clock
// is Date.now, held and moved by hand. search_fallback is the linear reader with no floor:
// searchHistoryLikeRows(plays, 0) = 2 x plays for a query with no match. Same harness as
// tests/lane70198-read-costs-sized-from-rows.test.ts; the failed reads wrap the store client's
// execute as tests/lane8596-record-plays-successor-reset-in-batch-70114-2-3.test.ts wraps batch.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

let failNext: RegExp | null = null;
vi.mock("@libsql/client", async (orig) => {
  const real = (await orig()) as typeof import("@libsql/client");
  return {
    ...real,
    createClient: (cfg: Parameters<typeof real.createClient>[0]) => {
      const c = real.createClient(cfg);
      const execute = c.execute.bind(c) as (s: unknown, a?: unknown) => ReturnType<typeof c.execute>;
      c.execute = (async (stmt: unknown, args?: unknown) => {
        const sql = typeof stmt === "string" ? stmt : (stmt as { sql: string }).sql;
        if (failNext && failNext.test(sql)) {
          failNext = null;
          throw new Error("lane70713: injected store failure");
        }
        return execute(stmt, args);
      }) as typeof c.execute;
      return c;
    },
  };
});

import { ledgerAdd } from "@/lib/db";
import { CALIBRATION, contextsFullPassRows, searchHistoryLikeRows } from "@/lib/read-costs";
import { ownerStore } from "./owner-store";
import { q, store } from "./lane8111-helpers";
import { resetStore } from "./adversarial/helpers";

const owner = ownerStore();
const PLAYS = 100;
const ADDED = 10;
const SIZE_READ = /FROM meta WHERE key IN \(\?, 'alltime_stats'\)/;
const PLAYS_COUNT = /COUNT\(context_uri\) AS contexted FROM plays/;

let t = Date.now();
const advance = (ms: number) => {
  t += ms;
};

async function ledger(reader: string): Promise<{ calls: number; rows: number }> {
  const r = await q(
    "SELECT coalesce(sum(calls), 0) AS calls, coalesce(sum(modeled_rows), 0) AS rows FROM usage_ledger WHERE reader = ?",
    [reader],
  );
  return { calls: Number(r[0].calls), rows: Number(r[0].rows) };
}

async function chargedSince(reader: string, from: { calls: number; rows: number }) {
  for (let i = 0; i < 100; i++) {
    const now = await ledger(reader);
    if (now.calls > from.calls) return { calls: now.calls - from.calls, rows: now.rows - from.rows };
    await new Promise((r) => setTimeout(r, 20));
  }
  return { calls: 0, rows: 0 };
}

/** The size search_fallback was charged at: one no-match query, 2 x plays. */
async function sizedAt(): Promise<number> {
  const from = await ledger("search_fallback");
  const rows = await owner.searchHistory("zzz");
  const got = await chargedSince("search_fallback", from);
  expect(rows.length).toBe(0);
  expect(got.calls).toBe(1);
  return got.rows / searchHistoryLikeRows(1, 0);
}

async function playsRowsIs(v: string) {
  for (let i = 0; i < 100; i++) {
    const r = await q("SELECT value FROM meta WHERE key = 'plays_rows'");
    if (r.length > 0 && String(r[0].value) === v) return;
    await new Promise((r) => setTimeout(r, 20));
  }
}

beforeAll(async () => {
  await resetStore();
  await owner.getLastSync(); // the open builds the schema
  const stmts: { sql: string; args: (string | number | null)[] }[] = [];
  for (let i = 0; i < 20; i++) {
    stmts.push({
      sql: "INSERT INTO tracks (id, name, artist, uri, duration_ms) VALUES (?,?,?,?,?)",
      args: [`t${i}`, `S${i}`, `A${i}`, `spotify:track:t${i}`, 200_000],
    });
  }
  const base = Date.parse("2026-11-01T00:00:00.000Z");
  for (let i = 0; i < PLAYS; i++) {
    stmts.push({
      sql: "INSERT INTO plays (track_id, played_at, context_type, context_uri, skipped, ctx_orphan) VALUES (?,?,?,?,?,0)",
      args: [
        `t${i % 20}`,
        new Date(base + i * 36 * 60_000).toISOString(),
        i % 5 === 4 ? null : "album",
        i % 5 === 4 ? null : `spotify:album:AL${i % 10}`,
        i % 10 <= 2 ? 1 : 0,
      ],
    });
  }
  const c = store();
  await c.batch(stmts, "write");
  c.close();
  await ledgerAdd("lane70713_open", 0);
  expect((await owner.recomputeAllTimeStats()).plays).toBe(70);
  expect(await q("SELECT value FROM meta WHERE key = 'plays_rows'")).toEqual([]);
  vi.spyOn(Date, "now").mockImplementation(() => t);
  advance(61_000); // past any memo the setup's own charges left
});
afterAll(() => vi.restoreAllMocks());

describe("70713: the store size lookup", { shuffle: false }, () => {
  it("never counted: sized from alltime_stats.plays (70)", async () => {
    expect(await sizedAt()).toBe(70);
  });

  it("inside the 60 s memo a new plays_rows is not read: still 70 (memo is read)", async () => {
    await q("INSERT OR REPLACE INTO meta (key, value) VALUES ('plays_rows', ?)", [String(PLAYS)]);
    advance(30_000);
    expect(await sizedAt()).toBe(70);
  });

  it("at exactly STORE_SIZE_MEMO_MS the memo has lapsed: plays_rows (100) wins over alltime_stats (70)", async () => {
    advance(30_000); // 60,000 ms after the memo was set
    expect(await sizedAt()).toBe(PLAYS);
  });

  it("the daily count refreshes the memo: 110 counted, charged 110 inside the same minute", async () => {
    const base = Date.parse("2026-12-01T00:00:00.000Z");
    for (let i = 0; i < ADDED; i++) {
      await q("INSERT INTO plays (track_id, played_at, context_type, context_uri, skipped, ctx_orphan) VALUES (?,?,NULL,NULL,0,0)", [
        `t${i}`,
        new Date(base + i * 600_000).toISOString(),
      ]);
    }
    await owner.unresolvedContextUris();
    await playsRowsIs(String(PLAYS + ADDED));
    expect(await q("SELECT value FROM meta WHERE key = 'plays_rows'")).toEqual([{ value: String(PLAYS + ADDED) }]);
    expect(await sizedAt()).toBe(PLAYS + ADDED);
  });

  it("a failed size read charges the calibration size and memoizes nothing", async () => {
    advance(61_000);
    failNext = SIZE_READ;
    expect(await sizedAt()).toBe(CALIBRATION.plays);
    expect(failNext).toBeNull();
    expect(await sizedAt()).toBe(PLAYS + ADDED);
  });

  it("a failed daily count charges the pass at the modeled size, contexted share from the calibration", async () => {
    const plays = PLAYS + ADDED; // the memo from the row above
    const from = await ledger("contexts_full_pass");
    failNext = PLAYS_COUNT;
    await owner.unresolvedContextUris();
    const got = await chargedSince("contexts_full_pass", from);
    expect(failNext).toBeNull();
    expect(got).toEqual({
      calls: 1,
      rows: contextsFullPassRows(plays, Math.round((plays * CALIBRATION.contextedPlays) / CALIBRATION.plays)),
    });
  });
});
