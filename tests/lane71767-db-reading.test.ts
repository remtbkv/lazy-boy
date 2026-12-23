// Lane 71767, finding 71738 row 6 (its finding 3): the daily budget chore reads Turso's rows read
// and written by each database (the app database and every user database the users table names)
// for yesterday, records them in budget_db_days with the user whose database it is, and projects
// the Turso dimensions from the last 7 days' readings as well as from the month-to-date mean.
// Before, the budget had one organization-wide figure projected from the month's mean, so it
// named no user and lagged a user who started reading mid-month. Counts only: every reply here is
// the platform API's, never a row of a user database.
import { readFileSync } from "node:fs";
import path from "node:path";
import { createClient } from "@libsql/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { appDatabaseUrl, getAppMeta } from "@/lib/app-db";
import { budgetReport, projectFromPace, projectMonth } from "@/lib/budget/budget";
import { orgPace, parseDbUsage, weekPace, type DbReading } from "@/lib/budget/db-usage";
import { getBudgetMode, readBudgetDay } from "@/lib/db";
import { runBudgetChore } from "@/lib/budget/daily";
import { rawClient, resetStore } from "./adversarial/helpers";

// The windowed database-usage reply lane 1904 captured for `lazyboy` on 2026-10-16.
const captured = JSON.parse(readFileSync(path.resolve(__dirname, "fixtures/turso-db-usage-2026-10-16.json"), "utf8"));
/** The captured reply with every count of rows read and written set to the given figures. */
function replyWith(rowsRead: number, rowsWritten: number) {
  const b = structuredClone(captured);
  for (const u of [b.database.usage, b.total, ...b.database.instances.map((i: { usage: unknown }) => i.usage), ...Object.values(b.instances)]) {
    (u as Record<string, number>).rows_read = rowsRead;
    (u as Record<string, number>).rows_written = rowsWritten;
  }
  return b;
}

const NOW = Date.parse("2026-12-19T09:00:00Z"); // 18.375 of December's 31 days
const YESTERDAY = "2026-12-18";
const FRIEND = "aaaaaaaaaaaa";
const FRIEND_DB = `lb-u-${FRIEND}`;
const ADMIN = "ownerownerow";

describe("parseDbUsage", () => {
  it("reads the captured Oct 16 reply's counts", () => {
    expect(parseDbUsage(captured)).toEqual({ rows_read: 5_209_457, rows_written: 24 });
  });
  it("sums the instances when no total is given", () => {
    const body = { database: { instances: [{ usage: { rows_read: 10, rows_written: 1 } }, { usage: { rows_read: 5, rows_written: 2 } }] } };
    expect(parseDbUsage(body)).toEqual({ rows_read: 15, rows_written: 3 });
  });
  it("answers null for an organization reply or an empty body", () => {
    expect(parseDbUsage({ organization: { usage: { rows_read: 1, rows_written: 1 } } })).toBeNull();
    expect(parseDbUsage(null)).toBeNull();
  });
});

describe("weekPace", () => {
  const r = (day: string, db: string, rows_read: number): DbReading => ({ day, db, uid: db === "app" ? null : db, rows_read, rows_written: 0 });
  it("averages each database over the days it has in the 7 days ending the last day", () => {
    const pace = weekPace(
      [
        // The admin: 7 days of 6M, and one 8 days back that falls outside.
        ...["12", "13", "14", "15", "16", "17", "18"].map((d) => r(`2026-12-${d}`, "lazyboy", 6e6)),
        r("2026-12-11", "lazyboy", 100e6),
        // A friend who joined two days ago: 1M then 3M, a mean of 2M, not 4M over 7.
        r("2026-12-17", FRIEND_DB, 1e6),
        r("2026-12-18", FRIEND_DB, 3e6),
        // A reading after the last day is not in the window.
        r("2026-12-19", FRIEND_DB, 50e6),
      ],
      YESTERDAY,
    );
    expect(pace.map((p) => [p.db, p.days, p.rows_read])).toEqual([
      ["lazyboy", 7, 6e6],
      [FRIEND_DB, 2, 2e6],
    ]);
    expect(orgPace(pace)).toEqual({ rows_read: 8e6, rows_written: 0 });
    expect(orgPace([])).toBeNull();
  });
});

describe("budgetReport with the 7-day pace", () => {
  it("projects month-to-date plus the pace over the month left when that is higher", () => {
    // 100M by Dec 19 09:00: the month's mean gives 100M x 31 / 18.375 = 168.71M (34%).
    expect(projectMonth(100e6, NOW)).toBeCloseTo((100e6 * 31) / 18.375, 0);
    // At 10M a day for the 12.625 days left: 100M + 126.25M = 226.25M (45%).
    expect(projectFromPace(100e6, 10e6, NOW)).toBeCloseTo(226.25e6, 0);
    const at = (week: number | null) =>
      budgetReport(
        { meter: null, turso: { rows_read: 100e6, rows_written: 0 }, tursoWeek: week === null ? null : { rows_read: week, rows_written: 0 } },
        {},
        "normal",
        NOW,
      ).dims.find((d) => d.dimension === "turso_rows_read")!;
    expect(at(null).projected).toBeCloseTo((100e6 * 31) / 18.375, 0);
    expect(at(10e6).projected).toBeCloseTo(226.25e6, 0);
    // A slower recent week never lowers the month-to-date projection.
    expect(at(1e6).projected).toBeCloseTo((100e6 * 31) / 18.375, 0);
    // 20M a day: 100M + 252.5M = 352.5M, 70.5%, economy.
    expect(at(20e6).mode).toBe("economy");
  });
});

describe("the daily budget chore's reading per database", () => {
  const realFetch = globalThis.fetch;
  const realEnv = { token: process.env.TURSO_PLATFORM_TOKEN, org: process.env.TURSO_ORG };
  // The store reset and the app database's open take seconds on a loaded machine.
  const SLOW = 60_000;
  const asked: string[] = [];
  const app = () => createClient({ url: appDatabaseUrl(), intMode: "number" });

  beforeEach(async () => {
    process.env.TURSO_PLATFORM_TOKEN = "platform-token";
    process.env.TURSO_ORG = "org";
    await resetStore();
    asked.length = 0;
    // app-db.ts's own open creates the app database and its schema.
    await getAppMeta("budget_mode");
    const a = app();
    await a.execute(`DELETE FROM users WHERE uid IN ('${ADMIN}', '${FRIEND}', 'gonegonegone')`);
    await a.execute(`INSERT INTO users (uid, account_id, spotify_id, db_name, status, status_at, is_admin, session_epoch, invited_at) VALUES
      ('${ADMIN}', 'acct-admin', 'sp-admin', 'lazyboy', 'active', 0, 1, 0, 0),
      ('${FRIEND}', 'acct-friend', 'sp-friend', '${FRIEND_DB}', 'active', 0, 0, 0, 0),
      ('gonegonegone', NULL, 'sp-gone', 'lb-u-gonegonegone', 'deleted', 0, 0, 0, 0)`);
    a.close();
    // The organization's month-to-date and each database's day, from the captured reply's shape.
    const perDb: Record<string, [number, number]> = {
      "lazyboy-app": [100_000, 2_000],
      lazyboy: [5_209_457, 24],
      [FRIEND_DB]: [12_000_000, 3_000],
    };
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const u = String(input);
      if (!u.startsWith("https://api.turso.tech/")) return realFetch(input);
      asked.push(u);
      const m = u.match(/\/databases\/([^/]+)\/usage\?from=([^&]+)&to=(.+)$/);
      if (!m) return Response.json({ organization: { usage: { rows_read: 100_000_000, rows_written: 1_000 } } });
      const [rows_read, rows_written] = perDb[decodeURIComponent(m[1])] ?? [0, 0];
      return Response.json(replyWith(rows_read, rows_written));
    }) as typeof fetch;
  }, SLOW);
  afterEach(async () => {
    globalThis.fetch = realFetch;
    if (realEnv.token === undefined) delete process.env.TURSO_PLATFORM_TOKEN;
    else process.env.TURSO_PLATFORM_TOKEN = realEnv.token;
    if (realEnv.org === undefined) delete process.env.TURSO_ORG;
    else process.env.TURSO_ORG = realEnv.org;
    const a = app();
    await a.execute(`DELETE FROM users WHERE uid IN ('${ADMIN}', '${FRIEND}', 'gonegonegone')`);
    a.close();
  }, SLOW);

  it("records yesterday's counts for three databases and projects from them", async () => {
    const out = await runBudgetChore(NOW);
    // Each database asked once, for yesterday's UTC day; the deleted user's never.
    const dbAsks = asked.filter((u) => u.includes("/databases/"));
    expect(dbAsks.map((u) => decodeURIComponent(u.match(/\/databases\/([^/]+)\//)![1])).sort()).toEqual(["lazyboy", "lazyboy-app", FRIEND_DB]);
    expect(dbAsks.every((u) => u.includes(encodeURIComponent("2026-12-18T00:00:00Z")) && u.includes(encodeURIComponent("2026-12-19T00:00:00Z")))).toBe(true);

    const c = await rawClient();
    const rows = (await c.execute("SELECT day, db, user_id, rows_read, rows_written FROM budget_db_days ORDER BY db")).rows.map((r) => ({ ...r }));
    expect(rows).toEqual([
      { day: YESTERDAY, db: "lazyboy", user_id: ADMIN, rows_read: 5_209_457, rows_written: 24 },
      { day: YESTERDAY, db: "lazyboy-app", user_id: null, rows_read: 100_000, rows_written: 2_000 },
      { day: YESTERDAY, db: FRIEND_DB, user_id: FRIEND, rows_read: 12_000_000, rows_written: 3_000 },
    ]);

    // 17,309,457 rows a day over 12.625 days on top of 100M: 318.53M, 64% of 500M, economy;
    // the month's mean alone said 168.71M, 34%, normal.
    const read = (await readBudgetDay()).find((r) => r.dimension === "turso_rows_read")!;
    expect(read.used).toBe(100_000_000);
    expect(read.projected).toBeCloseTo(100e6 + 17_309_457 * 12.625, 0);
    expect(read.mode).toBe("economy");
    expect(await getBudgetMode(0)).toBe("economy");
    // The outcome names each database, heaviest first, with its pace's share of a 31-day month.
    expect(out).toContain(`(read 3 of 3 yesterday): ${FRIEND_DB} 12.00M/day 74%, lazyboy 5.21M/day 32%, lazyboy-app 0.10M/day 1%`);
  }, SLOW);

  it("a database the platform does not answer for is left out, the rest recorded", async () => {
    const inner = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input).includes(`/databases/${FRIEND_DB}/`)) return new Response("no", { status: 500 });
      return inner(input);
    }) as typeof fetch;
    const out = await runBudgetChore(NOW);
    const c = await rawClient();
    const dbs = (await c.execute("SELECT db FROM budget_db_days ORDER BY db")).rows.map((r) => r.db);
    expect(dbs).toEqual(["lazyboy", "lazyboy-app"]);
    expect(out).toContain("(read 2 of 3 yesterday)");
    // 5,309,457 a day: 100M + 67.03M is under the month's mean, so the mean's 34% stands.
    const read = (await readBudgetDay()).find((r) => r.dimension === "turso_rows_read")!;
    expect(read.projected).toBeCloseTo((100e6 * 31) / 18.375, 0);
    expect(read.mode).toBe("normal");
  }, SLOW);
});
