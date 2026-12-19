// Lane 71533 (finding 70146-4, decided by lane 71590: model the `source` subquery's reads in
// the cost model). readPlaysByDay's SELECT_TRACK carries a `source` subquery that, for each song
// on the day, reads every play of that song ever (idx_plays_track), not one row per output row.
// The known answer from the QUEUE.md line: a day with one play each of two songs that were
// played 300 times elsewhere. The subquery alone reads 2 x 301 = 602 plays rows; main charged
// day_plays a constant dayPlaysRows() = 180.
import { beforeAll, describe, expect, it } from "vitest";
import { ledgerAdd } from "@/lib/db";
import { dayPlaysRows } from "@/lib/read-costs";
import { ownerStore } from "./owner-store";
import { q, store } from "./lane8111-helpers";

const owner = ownerStore();
const DAY = "2026-11-20";
const ELSEWHERE = 300;
const SONGS = ["s1", "s2"];

async function seed() {
  await owner.getLastSync(); // the open builds the schema
  const stmts: { sql: string; args: (string | number | null)[] }[] = [];
  const add = (sql: string, args: (string | number | null)[]) => void stmts.push({ sql, args });
  for (const id of SONGS) {
    add("INSERT INTO tracks (id, name, artist, uri, duration_ms) VALUES (?,?,?,?,?)", [
      id, `Song ${id}`, "Artist", `spotify:track:${id}`, 200_000,
    ]);
  }
  const play = "INSERT INTO plays (track_id, played_at, context_type, context_uri, skipped, ctx_orphan) VALUES (?,?,?,?,0,0)";
  const before = Date.parse("2026-09-01T00:00:00.000Z");
  SONGS.forEach((id, s) => {
    for (let i = 0; i < ELSEWHERE; i++) add(play, [id, new Date(before + (2 * i + s) * 3 * 3_600_000).toISOString(), null, null]);
    add(play, [id, `${DAY}T1${s}:00:00.000Z`, null, null]);
  });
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

beforeAll(async () => {
  await seed();
  await ledgerAdd("lane71533_open", 0); // opens the telemetry schema (usage_ledger) on the shared file
  expect(Number((await q("SELECT COUNT(*) AS n FROM plays"))[0].n)).toBe(2 * (ELSEWHERE + 1));
  const stats = await owner.recomputeAllTimeStats();
  expect(stats.plays).toBe(2 * (ELSEWHERE + 1));
  expect(stats.uniqueTracks).toBe(2);
});

describe("70146-4: day_plays charges the `source` subquery's reads of each song's plays", () => {
  it("two songs on the day, each played 301 times in all: the charge covers the subquery's 602 plays rows", async () => {
    const from = await ledger("day_plays");
    const rows = await owner.getPlaysByDay(DAY, 0);
    expect(rows.map((r) => [r.id, r.plays])).toEqual([["s2", 1], ["s1", 1]]);
    const got = await chargedSince("day_plays", from);
    console.log(`day_plays charged ${got.rows}; the source subquery alone reads 602 plays rows`);
    expect(got.calls).toBe(1);
    expect(got.rows).toBeGreaterThanOrEqual(602);
    expect(got.rows).toBe(dayPlaysRows(undefined, 602));
  });
});
