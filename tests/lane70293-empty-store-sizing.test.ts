// Lane 70293, finding 70201-2 (ported from review lane 70201's
// tests/lane70201-empty-store-sizing.test.ts). modeledPlaysCount fell back to the Aug 6
// calibration's 7,194 plays whenever meta held no positive `plays_rows` and no positive
// `alltime_stats.plays`, which is the steady state of an EMPTY store: countPlaysRows wrote
// `plays_rows` only `if (n > 0)`. history_payload
// (`historyPayloadRebuildRows(Math.max(plays, returned), returned)`) and the all-time recompute
// (`allTimeRecomputeRows(Math.max(plays, returned))`) were then charged 7,194 and 14,388 rows for
// scans that read none. The daily count now records 0 too, and a present `plays_rows` wins at 0.
// A store the daily pass has not counted yet still falls back to the calibration (first case).
// Same harness as lane 70198's test (ownerStore over the throwaway file, the usage_ledger read).
import { beforeAll, describe, expect, it } from "vitest";
import { ledgerAdd } from "@/lib/db";
import { CALIBRATION, historyPayloadRebuildRows } from "@/lib/read-costs";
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

// Each charge is fire-and-forget (afterResponse runs at once outside a request), so wait for
// the reader's call count to move.
async function chargedSince(reader: string, from: { calls: number; rows: number }) {
  for (let i = 0; i < 100; i++) {
    const now = await ledger(reader);
    if (now.calls > from.calls) return { calls: now.calls - from.calls, rows: now.rows - from.rows };
    await new Promise((r) => setTimeout(r, 20));
  }
  return { calls: 0, rows: 0 };
}

// The daily count writes `plays_rows` the same fire-and-forget way, so wait for the key to
// appear, bounded at 2 s like chargedSince (finding 70421-3).
async function countedPlaysRows() {
  for (let i = 0; i < 100; i++) {
    if ((await q("SELECT value FROM meta WHERE key = 'plays_rows'")).length > 0) return;
    await new Promise((r) => setTimeout(r, 20));
  }
}

beforeAll(async () => {
  await resetStore();
  await owner.getLastSync(); // the open builds the schema
  await ledgerAdd("lane70293_open", 0);
  expect(Number((await q("SELECT COUNT(*) AS n FROM plays"))[0].n)).toBe(0);
});

// The control must run before the counted suite's beforeAll, so the two suites keep file order (70485-5).
describe("70201-2 in file order", { shuffle: false }, () => {
  describe("70201-2: a store not yet counted", () => {
    it("control: history_payload before any daily count is sized from the calibration", async () => {
      expect(await q("SELECT value FROM meta WHERE key = 'plays_rows'")).toEqual([]);
      const from = await ledger("history_payload");
      const index = await owner.getHistoryIndex(null);
      const got = await chargedSince("history_payload", from);
      expect(index.plays.length).toBe(0);
      expect(got).toEqual({ calls: 1, rows: historyPayloadRebuildRows(CALIBRATION.plays, 0) });
    });
  });

  describe("70201-2: an empty store the daily pass counted is charged the 0 rows its scans read", () => {
    beforeAll(async () => {
      // The daily pass on the empty store: its count finds 0 rows.
      await owner.unresolvedContextUris();
      await countedPlaysRows();
    });

    it("history_payload over 0 plays rows charges 0", async () => {
      const from = await ledger("history_payload");
      const index = await owner.getHistoryIndex(null);
      const got = await chargedSince("history_payload", from);
      expect(index.plays.length).toBe(0);
      expect(got).toEqual({ calls: 1, rows: 0 });
    });

    it("alltime_recompute over 0 plays rows charges 0", async () => {
      const from = await ledger("alltime_recompute");
      const stats = await owner.recomputeAllTimeStats();
      const got = await chargedSince("alltime_recompute", from);
      expect(stats.plays).toBe(0);
      expect(got).toEqual({ calls: 1, rows: 0 });
    });

    it("control: the daily pass's own charge on the empty store is its exact 0", async () => {
      const r = await ledger("contexts_full_pass");
      expect(r.calls).toBeGreaterThanOrEqual(1);
      expect(r.rows).toBe(0);
    });
  });
});
