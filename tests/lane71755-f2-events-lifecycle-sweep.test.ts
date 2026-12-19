// Lane 71755, finding 71737 F2: a deleted friend's random uid outlived the account with no limit in
// two places, the app database's `events` and the telemetry store's `lifecycle_log`. /privacy:
// "Lazy Boy keeps only your Spotify account ID with a note ... for at most five days". The daily
// chores now delete an alarmed event whose uid has no users row (in the same sweep batch that
// deletes the `deleted` row), and every lifecycle line as old as a `deleted` row the sweep deletes.
import { createClient } from "@libsql/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAppMeta } from "@/lib/app-db";
import { runPhase4aChores, type DailyDeps } from "@/lib/daily-4a";
import { DELETED_ROW_SWEEP_MS } from "@/lib/deletion";
import { appendLifecycle, pruneLifecycleLog } from "@/lib/telemetry-lifecycle";
import { freshAppDb, seedUser } from "./isolation/harness";

const NOW = Date.UTC(2026, 11, 19, 9, 0);
const DAY = 86_400_000;
const ADMIN = "aaaaaaaaaaaa";
const LIVE = "bbbbbbbbbbbb";
const GONE = "cccccccccccc"; // deleted 6 days ago: its row goes in this run
const RECENT = "dddddddddddd"; // deleted 1 day ago: its row stays, so its events stay

let db: ReturnType<typeof freshAppDb>;
const q = async (sql: string, args: Record<string, string | number | null> = {}) => (await db.raw().execute({ sql, args })).rows;
const tele = () => createClient({ url: process.env.TURSO_DATABASE_URL!, intMode: "number" });

function deps(prune?: DailyDeps["pruneLifecycle"]): DailyDeps {
  return {
    now: () => NOW,
    deleteAccount: async () => ({ kind: "done" }),
    withdrawInvite: async () => ({ kind: "done" }),
    purgeDeparted: async () => {},
    reenableJobs: async () => "skipped",
    pruneLifecycle: prune,
  };
}

beforeEach(async () => {
  db = freshAppDb();
  await getAppMeta("schema_version");
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  db.close();
  vi.restoreAllMocks();
});

describe("71737 F2: events naming a deleted friend", () => {
  it("go with the friend's row once alarmed; live users', unalarmed and uid-less events stay", async () => {
    await seedUser(db.raw(), { uid: ADMIN, status: "active", admin: true });
    await seedUser(db.raw(), { uid: LIVE, status: "active" });
    await seedUser(db.raw(), { uid: GONE, status: "deleted", statusAt: NOW - 6 * DAY });
    await seedUser(db.raw(), { uid: RECENT, status: "deleted", statusAt: NOW - 1 * DAY });
    const ev: [number, string | null, string, number][] = [
      [1, GONE, "deleted", 1],
      [2, GONE, "revoked", 1],
      [3, GONE, "invalid-grant", 0], // not yet alarmed: kept until the health check has reported it
      [4, RECENT, "deleted", 1], // its row is still kept (day 2 of 5)
      [5, LIVE, "invalid-grant", 1],
      [6, ADMIN, "isolation", 1],
      [7, null, "grant-wide", 1],
      [8, "zzzzzzzzzzzz", "deleted", 1], // a uid with no row at all (an earlier sweep took it)
    ];
    for (const [id, uid, code, alarmed] of ev) {
      await q("INSERT INTO events (id, at, uid, code, alarmed) VALUES (:id, :at, :uid, :code, :alarmed)", { id, at: NOW - 6 * DAY, uid, code, alarmed });
    }

    const out = await runPhase4aChores(deps());

    expect(JSON.parse(out.sweeps)).toMatchObject({ deletedRows: 1, orphanEvents: 3 });
    expect((await q("SELECT id FROM events ORDER BY id")).map((r) => r.id)).toEqual([3, 4, 5, 6, 7]);
  });
});

describe("71737 F2: the lifecycle log", () => {
  it("loses every line as old as a swept `deleted` row; newer lines stay", async () => {
    const c = tele();
    try {
      await c.execute("DROP TABLE IF EXISTS lifecycle_log");
      await appendLifecycle({ at: NOW - 6 * DAY, uid: GONE, action: "deleted", by: "runtime" });
      await appendLifecycle({ at: NOW - DELETED_ROW_SWEEP_MS, uid: GONE, action: "disabled", by: "user.mjs" });
      await appendLifecycle({ at: NOW - DELETED_ROW_SWEEP_MS + 1, uid: RECENT, action: "deleted", by: "runtime" });
      await appendLifecycle({ at: NOW - DAY, uid: RECENT, action: "removed", by: "user.mjs" });

      const out = await runPhase4aChores(deps(pruneLifecycleLog));

      expect(out.lifecycleLog).toBe("pruned 2");
      expect((await c.execute("SELECT uid, action FROM lifecycle_log ORDER BY at")).rows.map((r) => `${r.uid}:${r.action}`)).toEqual([
        `${RECENT}:deleted`,
        `${RECENT}:removed`,
      ]);
    } finally {
      c.close();
    }
  });

  it("a store with no lifecycle log yet prunes nothing and creates none", async () => {
    const c = tele();
    try {
      await c.execute("DROP TABLE IF EXISTS lifecycle_log");
      expect(await pruneLifecycleLog(NOW)).toBe(0);
      expect((await c.execute("SELECT name FROM sqlite_master WHERE name = 'lifecycle_log'")).rows).toEqual([]);
    } finally {
      c.close();
    }
  });

  it("the runtime's chores prune it (the dep is wired, not left to a test)", async () => {
    const c = tele();
    try {
      await c.execute("DROP TABLE IF EXISTS lifecycle_log");
      await appendLifecycle({ at: 1, uid: GONE, action: "deleted", by: "runtime" });
      const out = await runPhase4aChores();
      expect(out.lifecycleLog).toBe("pruned 1");
      expect((await c.execute("SELECT count(*) AS n FROM lifecycle_log")).rows[0].n).toBe(0);
    } finally {
      c.close();
    }
  });
});
