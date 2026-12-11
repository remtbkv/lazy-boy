// Lane 70298 (review of lane 70293, finding 70201-2). countPlaysRows sets the per-process size memo
// to the count (60 s) as well as writing meta `plays_rows`, and lane 70293's cases charge
// history_payload within that minute, in the same process. So both halves of the fix can be
// reverted without a red case: modeledPlaysCount back to `rows > 0`, or the count writing
// `plays_rows` only `if (n > 0)`, each pass the suite, because the memo answers 0. On Vercel the
// daily count runs in the cron's invocation and Home's charge in another one, which has no memo and
// reads meta. This case moves the clock past the memo's 60 s, standing in for that other
// invocation. Same harness as tests/lane70293-empty-store-sizing.test.ts. Landed by lane 70338.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ledgerAdd } from "@/lib/db";
import { ownerStore } from "./owner-store";
import { q } from "./lane8111-helpers";
import { resetStore } from "./adversarial/helpers";

const owner = ownerStore();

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

// The daily count writes `plays_rows` fire-and-forget (afterResponse runs at once outside a
// request), so wait for the key to appear, bounded at 2 s like chargedSince (finding 70421-3).
async function countedPlaysRows() {
  for (let i = 0; i < 100; i++) {
    if ((await q("SELECT value FROM meta WHERE key = 'plays_rows'")).length > 0) return;
    await new Promise((r) => setTimeout(r, 20));
  }
}

beforeAll(async () => {
  await resetStore();
  await owner.getLastSync();
  await ledgerAdd("lane70298_open", 0);
  expect(Number((await q("SELECT COUNT(*) AS n FROM plays"))[0].n)).toBe(0);
  await owner.unresolvedContextUris(); // the daily pass: its count finds 0 rows
  await countedPlaysRows();
});
afterAll(() => vi.restoreAllMocks());

describe("70298: an empty store counted at 0 is sized 0 after the memo lapses", () => {
  it("the count left plays_rows = 0 in meta", async () => {
    expect(await q("SELECT value FROM meta WHERE key = 'plays_rows'")).toEqual([{ value: "0" }]);
  });

  it("history_payload charged 61 s later, with no memo, is sized from meta's 0", async () => {
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 61_000);
    const from = await ledger("history_payload");
    const index = await owner.getHistoryIndex(null);
    const got = await chargedSince("history_payload", from);
    expect(index.plays.length).toBe(0);
    expect(got, "[70298] sized off the calibration once the memo lapsed").toEqual({ calls: 1, rows: 0 });
  });
});
