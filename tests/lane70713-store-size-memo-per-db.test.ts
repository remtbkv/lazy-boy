// Lane 70713 (hand mutants over db.ts's store sizing, since c3bd014c). db.ts:3904 says the size
// memo is "Per (uid, db_name): each user's history has its own size". orphan-scope's per-user case
// holds the uid half (two uids); this row holds the db_name half: one uid on two databases
// (forUserAt, the Phase 2 identity read's way in, PHASE1.md), each counted by its daily pass inside
// the memo's minute, is charged at its own database's size. A memo keyed by the uid alone would
// size the first database off the second's count.
import { beforeAll, describe, expect, it } from "vitest";
import { createClient } from "@libsql/client";
import { forUserAt, ledgerAdd } from "@/lib/db";
import { searchHistoryLikeRows } from "@/lib/read-costs";
import { A, useUserFiles } from "./isolation/user-dbs";
import { q } from "./lane8111-helpers";

const SIZES = { "m-big": 40, "m-small": 6 } as const;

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

const fileClient = (db: string) =>
  createClient({ url: (process.env.STORE_URL_TEMPLATE as string).replaceAll("{db}", db), intMode: "number" });

beforeAll(async () => {
  useUserFiles();
  await ledgerAdd("lane70713_open", 0); // usage_ledger on the owner's file (telemetry shares it)
  const base = Date.parse("2026-11-01T00:00:00.000Z");
  for (const [db, n] of Object.entries(SIZES)) {
    await forUserAt(A, db).getLastSync(); // provisions the file for A
    const c = fileClient(db);
    try {
      const stmts = [
        { sql: "INSERT INTO tracks (id, name, artist, uri, duration_ms) VALUES ('t1','S1','A1','spotify:track:t1',200000)", args: [] },
      ];
      for (let i = 0; i < n; i++) {
        stmts.push({
          sql: "INSERT INTO plays (track_id, played_at, context_type, context_uri, skipped, ctx_orphan) VALUES ('t1', ?, NULL, NULL, 0, 0)",
          args: [new Date(base + i * 600_000).toISOString()] as never[],
        });
      }
      await c.batch(stmts, "write");
    } finally {
      c.close();
    }
  }
  // Each database's daily pass counts it, the big one first: both counts land inside one minute.
  for (const db of Object.keys(SIZES)) {
    await forUserAt(A, db).unresolvedContextUris();
    const c = fileClient(db);
    try {
      for (let i = 0; i < 100; i++) {
        if ((await c.execute("SELECT value FROM meta WHERE key = 'plays_rows'")).rows.length > 0) break;
        await new Promise((r) => setTimeout(r, 20));
      }
    } finally {
      c.close();
    }
  }
});

describe("70713: the size memo is per (uid, db_name)", () => {
  it("one uid's two databases are each charged at their own counted size", async () => {
    for (const [db, n] of Object.entries(SIZES)) {
      const from = await ledger("search_fallback");
      expect(await forUserAt(A, db).searchHistory("zzz")).toEqual([]);
      expect(await chargedSince("search_fallback", from), db).toEqual({ calls: 1, rows: searchHistoryLikeRows(n, 0) });
    }
  });
});
