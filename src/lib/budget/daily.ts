// The daily budget record (docs/multi-user/CAPACITY.md §6), run by the daily chores
// (/api/cron/daily). It reads the meter's month-to-date sums (the telemetry store) and Turso's
// month-to-date usage (the usage check's own platform read), runs budget.ts over them, stores
// one row per dimension for /usage, and writes the app-wide mode the hot paths read.
//
// A source that does not answer leaves its dimensions unmeasured, and each keeps the worse of
// the mode it had in the last record and the stored app mode (with no record, the stored app
// mode; finding 71014-1: a record that failed soft leaves an older, lower one as the last), so
// an outage never lifts economy or freeze. An absent stored mode counts as normal; a read of it that fails leaves
// such a dimension (unmeasured, no record) with no mode, so it takes no part in the app's mode
// and is not recorded, and a run with nothing measured or recorded writes no mode and fails
// (finding 70533-1). The exception to "never lifts": with that read failed, a measured dimension
// the record lacks starts from normal, so one projected between ROOM and ECONOMY_ABOVE (budget.ts)
// stays normal, and with the record unreadable too the run can write normal over a stored economy
// or freeze (finding 71349-1). The record going to the telemetry store fails soft; the mode is the one
// write that has to land: a failed write is tried once more in the run (finding 71014-2: a stored
// mode left below the record is what an outage of the record falls back to), and a second
// failure fails the chore where /api/cron/daily shows it.
import "server-only";
import { getBudgetMode, readBudgetDay, readMeter, recordBudgetDay, setBudgetMode } from "@/lib/db";
import { fetchOrgUsage } from "@/lib/usage-check";
import { DIMENSIONS, budgetReport, monthSpan, worstMode, type Dimension } from "@/lib/budget/budget";
import { isMode, type Mode } from "@/lib/budget/modes";

const utcDay = (at: number) => new Date(at).toISOString().slice(0, 10);
const isDimension = (v: string): v is Dimension => (DIMENSIONS as readonly string[]).includes(v);

/** One line for the chores' outcome: the app's mode, then each dimension's share and mode. */
export async function runBudgetChore(now = Date.now()): Promise<string> {
  const [meter, turso, last, stored] = await Promise.all([
    readMeter(utcDay(monthSpan(now).start)).catch(() => null),
    fetchOrgUsage().catch(() => null),
    readBudgetDay().catch(() => []),
    // null only when the read fails: an absent stored mode is normal.
    getBudgetMode(0).then(
      (m) => m ?? "normal",
      () => null,
    ),
  ]);
  const prev: Partial<Record<Dimension, Mode>> = {};
  for (const r of last) if (isDimension(r.dimension) && isMode(r.mode)) prev[r.dimension] = r.mode;
  const full = budgetReport({ meter, turso }, prev, stored ?? "normal", now);
  // With the stored mode unread, an unmeasured dimension with no record has no mode.
  const known = stored !== null ? full.dims : full.dims.filter((d) => d.used !== null || prev[d.dimension] !== undefined);
  if (known.length === 0) throw new Error("nothing measured or recorded and the stored mode unreadable: no mode written");
  const mode = worstMode(known.map((d) => d.mode));

  const day = utcDay(now);
  const recorded = await recordBudgetDay(
    known.map((d) => ({ ...d, day, at: now })),
  ).then(
    () => true,
    () => false,
  );
  await setBudgetMode(mode).catch(() => setBudgetMode(mode));
  const dims = known
    .map((d) => `${d.dimension} ${d.fraction === null ? "unmeasured" : `${Math.round(d.fraction * 100)}%`} ${d.mode}`)
    .join(", ");
  return `${mode}: ${dims}${recorded ? "" : " (record not stored)"}`;
}
