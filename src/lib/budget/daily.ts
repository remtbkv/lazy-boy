// The daily budget record (docs/multi-user/CAPACITY.md §6), run by the daily chores
// (/api/cron/daily). It reads the meter's month-to-date sums (the telemetry store) and Turso's
// month-to-date usage (the usage check's own platform read), runs budget.ts over them, stores
// one row per dimension for /usage, and writes the app-wide mode the hot paths read.
//
// It also takes the daily reading per database (db-usage.ts, lane 71738 row 6): yesterday's rows
// read and written by the app database and each user database, from Turso's windowed usage
// endpoint, into budget_db_days. The last 7 days of those readings give the Turso dimensions a
// second projection, and the outcome line names each database's pace.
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
import { usageDatabases } from "@/lib/app-db";
import {
  getBudgetMode,
  readBudgetDay,
  readDbReadings,
  readMeter,
  recordBudgetDay,
  recordDbReadings,
  setBudgetMode,
} from "@/lib/db";
import { fetchOrgUsage } from "@/lib/usage-check";
import { DIMENSIONS, HARD_LIMITS, budgetReport, monthSpan, worstMode, type Dimension } from "@/lib/budget/budget";
import {
  APP_DATABASE_NAME,
  WEEK_DAYS,
  orgPace,
  parseDbUsage,
  weekPace,
  type DbReading,
} from "@/lib/budget/db-usage";
import { isMode, type Mode } from "@/lib/budget/modes";

const DAY_MS = 86_400_000;
const utcDay = (at: number) => new Date(at).toISOString().slice(0, 10);
const isDimension = (v: string): v is Dimension => (DIMENSIONS as readonly string[]).includes(v);
// The platform API hung for over 20 minutes on 2026-08-08 (usage-check.ts).
const PLATFORM_TIMEOUT_MS = 15_000;

/** One database's counts for one closed UTC day; null when unconfigured, refused, hung or
 *  answered without them. */
async function fetchDbDay(db: string, day: string): Promise<DbReading | null> {
  const token = process.env.TURSO_PLATFORM_TOKEN;
  const org = process.env.TURSO_ORG;
  if (!token || !org) return null;
  const from = `${day}T00:00:00Z`;
  const to = `${utcDay(Date.parse(from) + DAY_MS)}T00:00:00Z`;
  try {
    const res = await fetch(
      `https://api.turso.tech/v1/organizations/${org}/databases/${encodeURIComponent(db)}/usage` +
        `?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
      { headers: { Authorization: `Bearer ${token}` }, cache: "no-store", signal: AbortSignal.timeout(PLATFORM_TIMEOUT_MS) },
    );
    if (!res.ok) return null;
    const counts = parseDbUsage(await res.json());
    return counts ? { ...counts, day, db, uid: null } : null;
  } catch {
    return null;
  }
}

/** Yesterday's reading of the app database and every user database, recorded; then the last
 *  7 days' readings. A user list that cannot be read leaves the app database's alone. */
async function dbReadings(now: number): Promise<{ week: DbReading[]; read: number; of: number }> {
  const day = utcDay(now - DAY_MS);
  const users = await usageDatabases().catch(() => [] as { uid: string; dbName: string }[]);
  const targets = [{ db: APP_DATABASE_NAME, uid: null as string | null }, ...users.map((u) => ({ db: u.dbName, uid: u.uid }))];
  const got = await Promise.all(
    targets.map(async (t) => {
      const r = await fetchDbDay(t.db, day);
      return r && { ...r, uid: t.uid };
    }),
  );
  const readings = got.filter((r): r is DbReading => r !== null);
  await recordDbReadings(readings.map((r) => ({ ...r, at: now }))).catch(() => {});
  const week = await readDbReadings(utcDay(now - WEEK_DAYS * DAY_MS), day).catch(() => readings);
  return { week, read: readings.length, of: targets.length };
}

const millions = (n: number) => `${(n / 1e6).toFixed(2)}M`;

/** One line for the chores' outcome: the app's mode, then each dimension's share and mode,
 *  then each database's rows read a day over the last 7 days and that pace's share of a month. */
export async function runBudgetChore(now = Date.now()): Promise<string> {
  const [meter, turso, last, stored, dbs] = await Promise.all([
    readMeter(utcDay(monthSpan(now).start)).catch(() => null),
    fetchOrgUsage().catch(() => null),
    readBudgetDay().catch(() => []),
    // null only when the read fails: an absent stored mode is normal.
    getBudgetMode(0).then(
      (m) => m ?? "normal",
      () => null,
    ),
    dbReadings(now).catch(() => ({ week: [] as DbReading[], read: 0, of: 0 })),
  ]);
  const prev: Partial<Record<Dimension, Mode>> = {};
  for (const r of last) if (isDimension(r.dimension) && isMode(r.mode)) prev[r.dimension] = r.mode;
  const pace = weekPace(dbs.week, utcDay(now - DAY_MS));
  const full = budgetReport({ meter, turso, tursoWeek: orgPace(pace) }, prev, stored ?? "normal", now);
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
  const { start, end } = monthSpan(now);
  const monthDays = (end - start) / DAY_MS;
  const perDb = pace
    .map((p) => `${p.db} ${millions(p.rows_read)}/day ${Math.round(((p.rows_read * monthDays) / HARD_LIMITS.turso_rows_read) * 100)}%`)
    .join(", ");
  const readingLine = `; turso by database, ${WEEK_DAYS}-day pace (read ${dbs.read} of ${dbs.of} yesterday): ${perDb || "none"}`;
  return `${mode}: ${dims}${recorded ? "" : " (record not stored)"}${readingLine}`;
}
