// Lane 8592: five doc-drift findings in db.ts and the docs that repeat it (70113-3, 70114-5,
// 70115-2, 70116-5, 70117-5, ported from those audits' docs-match-code tests). Each "docs" case
// holds a comment or doc sentence to what the code does; the controls pin the code facts the
// sentences now state, so a code change that makes the new wording false goes red too.
// Reads source files, plus store checks over the throwaway local SQLite file.
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LIBRARY_RESCAN_MS } from "@/lib/budget/modes";
import { ownerStore } from "./owner-store";
import { play, resetStore } from "./adversarial/helpers";

const root = path.resolve(__dirname, "..");
const read = (p: string) => readFileSync(path.join(root, p), "utf8");
const flat = (s: string) => s.replace(/\s+/g, " ");
const db = read("src/lib/db.ts");
const gotchas = flat(read("docs/GOTCHAS.md"));
const arch = flat(read("docs/ARCHITECTURE.md"));
const store = ownerStore();

/** The tables TELEMETRY_SCHEMA creates. */
function telemetryTables(): string[] {
  const schema = db.slice(db.indexOf("const TELEMETRY_SCHEMA"), db.indexOf("async function migrateCore"));
  return [...schema.matchAll(/CREATE TABLE IF NOT EXISTS (\w+)/g)].map((m) => m[1]);
}

function fnBody(src: string, header: string): string {
  const start = src.indexOf(header);
  const next = src.indexOf("\nasync function ", start + header.length);
  return src.slice(start, next < 0 ? undefined : next);
}

describe("lane 8592 controls: the code facts the reworded docs state", () => {
  it("telemetry holds six tables, the all-time list and history version ride the slow marker, the daily route prunes and heals", () => {
    // budget_db_days since lane 71767 (71738 row 6), landed by lane 71758.
    expect(telemetryTables()).toEqual(["api_log", "usage_ledger", "client_metrics", "cpu_meter", "budget_days", "budget_db_days"]);
    expect(db).toMatch(/async function getAllTimePlays[\s\S]{0,400}const seq = await slowSeq\(u\);/);
    expect(db).toMatch(/async function getHistoryIndexVersion\(u: UserDb\): Promise<string \| null> \{\n {2}return slowSeq\(u\);/);
    expect(db).toMatch(/playsByDayFrozen\(u\.uid, epoch, u\.dbName, day, zone, seq\)/);
    expect(db).toContain("return day <= addDays(todayIn(zone), -FROZEN_AFTER_DAYS);"); // lane 72720, call 2 A
    expect(fnBody(db, "async function readDailyStats(")).not.toContain("orderedRealPlays(");
    // production's daily route calls runDailyChores; the chores are in daily-chores.ts (lane 71710)
    const daily = read("src/lib/daily-chores.ts");
    const sync = read("src/app/api/cron/sync/route.ts");
    for (const chore of ["recomputeAllTimeStats", "pruneApiLog", "pruneClientMetrics"]) {
      expect(daily).toContain(chore);
      expect(sync).not.toContain(chore);
    }
    expect(db).toContain("async function acquireLock(u: UserDb, name: string, ttlMs: number): Promise<string | null>");
    expect(LIBRARY_RESCAN_MS).toEqual({ normal: 30 * 60_000, economy: 120 * 60_000, freeze: null });
  });

  describe("store", () => {
    beforeEach(resetStore);
    afterEach(() => vi.useRealTimers());

    it("a past day's row shows the From of the song's latest play overall", async () => {
      await store.recordContexts([
        { uri: "spotify:album:AL", name: "The Album", type: "album" },
        { uri: "spotify:playlist:ROAD", name: "Road", type: "playlist" },
      ]);
      await store.recordPlays([
        play("X", "2026-12-05T10:00:00.000Z", 200_000, { contextType: "album", contextUri: "spotify:album:AL" }),
      ]);
      await store.recordPlays([
        play("X", "2026-12-08T10:00:00.000Z", 200_000, { contextType: "playlist", contextUri: "spotify:playlist:ROAD" }),
      ]);
      const row = (await store.getPlaysByDay("2026-12-05", 0)).find((r) => r.id === "X");
      expect(row?.source).toBe("Road");
    });

    it("the history version does not move when a song finishes inside the 10-min window", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-12-09T15:00:00.000Z"));
      await store.recordPlays([play("a", "2026-12-09T14:57:00.000Z", 180_000)]);
      const v1 = await store.getHistoryIndexVersion();
      vi.setSystemTime(new Date("2026-12-09T15:03:00.000Z"));
      await store.recordPlays([play("b", "2026-12-09T15:02:00.000Z", 180_000)]);
      expect(await store.getHistoryIndexVersion()).toBe(v1);
    });
  });
});

describe("lane 8592 docs: each sentence the five findings name matches the code", () => {
  it("70113-3: no doc counts three telemetry tables, and the header, client doc and docs name all five", () => {
    const tables = telemetryTables();
    expect(db).not.toMatch(/three log tables/i);
    expect(gotchas).not.toMatch(/`getTelemetryClient\(\)` is `api_log`, `client_metrics` and `usage_ledger` and nothing else/);
    expect(arch).not.toMatch(/holds the three log tables/);
    const header = db.slice(0, db.indexOf('import "server-only"'));
    const clientDoc = db.slice(db.lastIndexOf("/**", db.indexOf("function getTelemetryClient()")), db.indexOf("function getTelemetryClient()"));
    for (const t of tables) {
      expect(header, `db.ts header lacks ${t}`).toContain(t);
      expect(clientDoc, `getTelemetryClient's doc lacks ${t}`).toContain(t);
      expect(gotchas, `GOTCHAS lacks ${t}`).toContain(`\`${t}\``);
      expect(arch, `ARCHITECTURE lacks ${t}`).toContain(`\`${t}\``);
    }
  });

  it("70114-5: day source, FROZEN keys, orderedRealPlays' callers, the heal's route", () => {
    expect(db).not.toContain("`plays`/`lastPlayed`/`source` are scoped to that day");
    expect(gotchas).not.toContain("drops the marker from the key");
    expect(gotchas).not.toContain("a day older than **today−2");
    expect(gotchas).not.toContain("costs zero DB reads. The cutoff");
    expect(db).not.toContain("getDailyStats and getAllTimeStats both need this");
    expect(db).not.toContain("unconditional recompute (cron/sync route)");
  });

  it("70115-2: the all-time list is not LIVE, and the history version is not the write marker", () => {
    expect(gotchas).not.toMatch(/\*\*LIVE\*\* \(today, yesterday, the strip, the all-time list/);
    expect(flat(db)).not.toMatch(/LIVE — today, yesterday, the strip, the all-time list/);
    const route = flat(read("src/app/api/search/history/route.ts"));
    expect(route).not.toMatch(/its version is the write marker, so it moves whenever a song finishes/);
    expect(route).toMatch(/slow marker/);
  });

  it("70116-5: the new-playlist wait is the rescan interval, and the cooldown comment sits on its function", () => {
    const actions = flat(read("src/app/(app)/actions.ts"));
    const m = actions.match(/until the next full library sync \(up to (\d+) min/);
    expect(m && Number(m[1])).toBe((LIBRARY_RESCAN_MS.normal ?? 0) / 60_000);
    expect(flat(db)).not.toContain("a sync, at most every 15 min");
    // Lane 71710: the comment's placement check went with getSpotifyCooldownUntil; production keeps
    // each bucket's cooldown in the app database (app-db.ts extendCooldown, `cooldown:<bucket>`).
    expect(db).not.toContain("export async function getSpotifyCooldownUntil");
  });

  it("70117-5: the API-log route, acquireLock's return, pruneClientMetrics' doc", () => {
    expect(db).not.toMatch(/Retention is enforced by the daily\s*\n\/\/ cron tick \(cron\/sync route\)/);
    expect(db).not.toContain("Returns true iff acquired");
    const doc = db.indexOf("/** client_metrics had NO prune");
    expect(doc).toBeGreaterThan(-1);
    const next = db.slice(db.indexOf("*/", doc) + 2).trimStart();
    expect(next.startsWith("export async function pruneClientMetrics")).toBe(true);
  });
});
