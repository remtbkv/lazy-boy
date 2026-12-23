// Lane 71753, row 7 of lane 71738's table: the claim reads by range, and `events` has an index on
// (code, at). The claim's `key LIKE 'cooldown:%'` could not use app_meta's primary key (SCAN
// app_meta, every row, every tick, health_red:<ms> rows included), and the owner alarm's and the
// grant reads' `events` subqueries scanned the table. The statements the real code sends are
// captured at the client and each SELECT's query plan is read on the app database the production
// open path built: no SCAN of app_meta or events is left.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hooks = vi.hoisted(() => ({ sql: [] as string[] }));
vi.mock("@libsql/client", async (importOriginal) => {
  const m = await importOriginal<typeof import("@libsql/client")>();
  const sqlOf = (s: unknown) => (typeof s === "string" ? s : String((s as { sql: string }).sql));
  return {
    ...m,
    createClient: (cfg: Parameters<typeof m.createClient>[0]) => {
      const c = m.createClient(cfg);
      const execute = c.execute.bind(c);
      const batch = c.batch.bind(c);
      c.execute = ((s: Parameters<typeof execute>[0], a?: unknown) => {
        hooks.sql.push(sqlOf(s));
        return (execute as (x: unknown, y?: unknown) => ReturnType<typeof execute>)(s, a);
      }) as typeof c.execute;
      c.batch = ((s: Parameters<typeof batch>[0], mode?: Parameters<typeof batch>[1]) => {
        for (const x of s) hooks.sql.push(sqlOf(x));
        return batch(s, mode);
      }) as typeof c.batch;
      return c;
    },
  };
});

const app = await import("@/lib/app-db");
const { freshAppDb, seedUser } = await import("./isolation/harness");

const NOW = Date.UTC(2026, 11, 19, 12, 0);
let db: ReturnType<typeof freshAppDb>;

/** The query plan's detail lines for `sql`, its parameters bound to NULL. */
async function plan(sql: string): Promise<string[]> {
  // Named parameters outside quoted literals (converge/final's statements quote keys such as
  // 'deletion_hold:', lane 71758).
  const names = [...new Set(sql.replace(/'[^']*'/g, "''").match(/:[A-Za-z_][A-Za-z0-9_]*/g) ?? [])];
  const args = Object.fromEntries(names.map((n) => [n.slice(1), null]));
  return (await db.raw().execute({ sql: `EXPLAIN QUERY PLAN ${sql}`, args })).rows.map((r) => String(r.detail));
}

beforeEach(async () => {
  db = freshAppDb();
  await app.getAppMeta("schema_version");
  await seedUser(db.raw(), { uid: "aaaaaaaaaaaa", status: "active", admin: true });
  hooks.sql.length = 0;
});
afterEach(() => {
  db.close();
});

describe("71738 row 7: the claim reads by range, events by its index", () => {
  it("the app schema's step 4 adds idx_events_code_at (step 3 is 71805's tab_at)", async () => {
    expect(app.APP_SCHEMA_VERSION).toBeGreaterThanOrEqual(4); // 5 since 71760 F2 added requests.client_key
    const idx = await db.raw().execute("SELECT sql FROM sqlite_master WHERE name = 'idx_events_code_at'");
    expect(String(idx.rows[0].sql)).toMatch(/ON events \(code, at\)/);
  });

  it("the claim's cooldown read is a SEARCH on app_meta's key, and it still answers every bucket and nothing else", async () => {
    await app.extendCooldown("player", NOW + 60_000);
    await app.extendCooldown("recently-played", NOW + 120_000);
    await db.raw().execute(
      "INSERT INTO app_meta (key, value) VALUES ('cooldown', 'x'), ('cooldowns', 'x'), ('cooldown;', 'x'), ('health_red:1', '1'), ('coolness', 'x')",
    );
    hooks.sql.length = 0;
    const claim = await app.claimDueUsers({ tick: "t1", now: NOW, signups: "invite" });
    expect(claim.cooldowns).toEqual({ player: NOW + 60_000, "recently-played": NOW + 120_000 });
    // The range read itself: converge/final's claim view also reads one cooldown key by equality (lane 71758).
    const read = hooks.sql.find((s) => /FROM app_meta WHERE key >= 'cooldown:'/.test(s))!;
    expect(read).toBeDefined();
    const p = await plan(read);
    expect(p.join(" | ")).toMatch(/SEARCH app_meta USING INDEX sqlite_autoindex_app_meta_1 \(key>\? AND key<\?\)/);
    expect(p.some((d) => /SCAN app_meta/.test(d))).toBe(false);
  });

  it("no statement of the tick's claim, the owner alarm or the grant reads scans app_meta or events", async () => {
    await app.readOwnerAlarm(NOW);
    await app.claimDueUsers({ tick: "t1", now: NOW, signups: "invite" });
    await app.readGrantCase("aaaaaaaaaaaa", NOW, NOW - 86_400_000);
    await app.grantFailuresSince(NOW - 86_400_000);
    const selects = hooks.sql.filter((s) => /^\s*SELECT/i.test(s) && /\b(app_meta|events)\b/.test(s));
    expect(selects.length).toBeGreaterThanOrEqual(5);
    for (const s of selects) {
      const p = await plan(s);
      expect(p.filter((d) => /SCAN (app_meta|events|e)\b/.test(d)), `${s}\n${p.join("\n")}`).toEqual([]);
    }
  });
});
