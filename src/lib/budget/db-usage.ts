// The daily reading per database (lane 71738 row 6, its finding 3): Turso's count of each
// database's rows read and written on one closed UTC day, for every user database and the app
// database, so the budget names which user a rise in the organization's total comes from. Counts
// only: the reading is Turso's platform API answer about a database, never a row inside it.
// Pure; daily.ts fetches and records the readings and budget.ts projects from them.

/** The app database's name on Turso (app-db.ts's header). Named, not derived from
 *  APP_DATABASE_URL, for the reason usage-check.ts names its database. */
export const APP_DATABASE_NAME = "lazyboy-app";

/** The days a reading's pace averages over. */
export const WEEK_DAYS = 7;

export type DbCounts = { rows_read: number; rows_written: number };

/** One database's reading for one UTC day. `uid` is the user whose database it is; null for the
 *  app database. */
export type DbReading = DbCounts & { day: string; db: string; uid: string | null };

const isCount = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;

/** The counts in a reply of Turso's windowed database-usage endpoint
 *  (`/v1/organizations/{org}/databases/{db}/usage?from=&to=`), the shapes usage-check.ts reads:
 *  a pre-summed total at `total`, `database.total` or `database.usage`, else the sum of
 *  `database.instances[].usage` (a database moved between instances lists the old one too).
 *  null when the reply carries neither count. */
export function parseDbUsage(body: unknown): DbCounts | null {
  const b = (body ?? {}) as {
    total?: Record<string, unknown>;
    database?: {
      total?: Record<string, unknown>;
      usage?: Record<string, unknown>;
      instances?: { usage?: Record<string, unknown> }[];
    };
  };
  for (const t of [b.total, b.database?.total, b.database?.usage]) {
    if (t && isCount(t.rows_read) && isCount(t.rows_written)) {
      return { rows_read: t.rows_read, rows_written: t.rows_written };
    }
  }
  const instances = b.database?.instances;
  if (!Array.isArray(instances)) return null;
  let seen = false;
  const sum = { rows_read: 0, rows_written: 0 };
  for (const i of instances) {
    const u = i?.usage;
    if (u && isCount(u.rows_read) && isCount(u.rows_written)) {
      sum.rows_read += u.rows_read;
      sum.rows_written += u.rows_written;
      seen = true;
    }
  }
  return seen ? sum : null;
}

const DAY_MS = 86_400_000;
const dayMs = (day: string) => Date.parse(`${day}T00:00:00Z`);

/** Each database's mean a day over the readings of the `WEEK_DAYS` UTC days ending `lastDay`,
 *  over the days it has a reading for: a database read on two of them (a friend who joined two
 *  days ago, a day the platform did not answer) averages over two, so its pace is not diluted.
 *  Sorted by rows read a day, highest first. */
export function weekPace(
  readings: readonly DbReading[],
  lastDay: string,
): { db: string; uid: string | null; days: number; rows_read: number; rows_written: number }[] {
  const last = dayMs(lastDay);
  const first = last - (WEEK_DAYS - 1) * DAY_MS;
  const by = new Map<string, { db: string; uid: string | null; days: number; rows_read: number; rows_written: number }>();
  for (const r of readings) {
    const at = dayMs(r.day);
    if (!(at >= first && at <= last)) continue;
    const e = by.get(r.db) ?? { db: r.db, uid: r.uid, days: 0, rows_read: 0, rows_written: 0 };
    e.days += 1;
    e.rows_read += r.rows_read;
    e.rows_written += r.rows_written;
    by.set(r.db, e);
  }
  return [...by.values()]
    .map((e) => ({ ...e, rows_read: e.rows_read / e.days, rows_written: e.rows_written / e.days }))
    .sort((a, b) => b.rows_read - a.rows_read || a.db.localeCompare(b.db));
}

/** The organization's pace a day: every database's mean summed. null with no reading. */
export function orgPace(pace: ReturnType<typeof weekPace>): DbCounts | null {
  if (pace.length === 0) return null;
  return pace.reduce(
    (s, p) => ({ rows_read: s.rows_read + p.rows_read, rows_written: s.rows_written + p.rows_written }),
    { rows_read: 0, rows_written: 0 },
  );
}
