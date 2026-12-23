// Lane 71481 (multi-user PLAN §8.3, §11.3; PLAN_LANES.md "71481 P2"): scripts/fill-listened-ms.mjs,
// P2's one-time fill of plays.listened_ms, and verify-derived.mjs's listened_ms checks, run as child
// processes on a throwaway store built here from db.ts's own CORE_SCHEMA as a pre-P2 build leaves
// it (skipped ruled, no listened_ms column). No other store is ever named.
//
// Fixture F1 (PLAN_LANES.md "Shared definitions", copied here because this lane runs beside 71480,
// which creates tests/fixtures/history-f1.ts). played_at is the END stamp; the value is
// skip-rule.ts listenedMs(previous real play's played_at, played_at, duration):
//   p1 tA 2026-10-31T23:50:00.000Z skipped 0  200000  (no predecessor: ran in full)
//   p2 tB 2026-10-31T23:53:00.000Z skipped 0  180000  (gap 180 s = the song)
//   p3 tA 2026-11-01T00:00:30.000Z skipped 0  200000  (gap 450 s, capped at the song)
//   p4 tB 2026-11-01T00:01:00.000Z skipped 1   30000  (gap 30 s < 40% of 180 s)
//   p5 tC 2026-11-01T00:12:00.000Z skipped 0  600000  (duration unknown: the 10-min fallback; its
//                                                       predecessor p4 is a skip, still in the chain)
//   p6 tA 2026-11-15T10:00:00.000Z skipped 0  200000
//   p7 tA 2026-11-15T10:00:03.000Z skipped 1       0  (ran 3 s, under 5 s)
//   k1 tK 2026-05-30T00:00:00.000Z backfill        NULL (catalog rows stay NULL)
// Counted plays p1, p2, p3, p5, p6: SUM(listened_ms) = 1,380,000 = all-time durationMs.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createClient } from "@libsql/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { processEnv } from "./child-env";

const root = path.resolve(__dirname, "..");
const scratch = mkdtempSync(path.join(tmpdir(), "lb71481-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const U = "aaaaaaaaaaaa";

const F1_TRACKS: [string, string, string, string | null, string | null, number | null][] = [
  ["tA", "Song A", "Artist 1", "Album X", "https://i.scdn.co/image/a", 200000],
  ["tB", "Song B", "Artist 2", "Album Y", "https://i.scdn.co/image/b", 180000],
  ["tC", "Song C", "Artist 1", "Album X", "https://i.scdn.co/image/a", null],
  ["tK", "Song K", "Artist 3", null, null, 240000],
];
// [name, track, played_at, context_type, skipped, listened_ms]
const F1_PLAYS: [string, string, string, string | null, number, number | null][] = [
  ["p1", "tA", "2026-10-31T23:50:00.000Z", null, 0, 200000],
  ["p2", "tB", "2026-10-31T23:53:00.000Z", null, 0, 180000],
  ["p3", "tA", "2026-11-01T00:00:30.000Z", null, 0, 200000],
  ["p4", "tB", "2026-11-01T00:01:00.000Z", null, 1, 30000],
  ["p5", "tC", "2026-11-01T00:12:00.000Z", null, 0, 600000],
  ["p6", "tA", "2026-11-15T10:00:00.000Z", null, 0, 200000],
  ["p7", "tA", "2026-11-15T10:00:03.000Z", null, 1, 0],
  ["k1", "tK", "2026-05-30T00:00:00.000Z", "backfill", 0, null],
];
const P5_AT = "2026-11-01T00:12:00.000Z";
const P6_AT = "2026-11-15T10:00:00.000Z";
const F1_ALLTIME = JSON.stringify({ plays: 5, uniqueTracks: 3, durationMs: 1380000, since: "2026-10-31T23:50:00.000Z" });

/** A store as the pre-P2 build leaves it: db.ts's CORE_SCHEMA plus migrateCore's columns, no listened_ms. */
async function makeStore(name: string, plays = F1_PLAYS): Promise<string> {
  const url = `file:${path.join(scratch, `${name}.db`)}`;
  const src = readFileSync(path.join(root, "src/lib/db.ts"), "utf8");
  const core = src.match(/const CORE_SCHEMA = `([\s\S]*?)`;/)![1];
  const c = createClient({ url });
  await c.executeMultiple(`${core}
    ALTER TABLE contexts ADD COLUMN checked_at TEXT;
    ALTER TABLE plays ADD COLUMN ctx_orphan INTEGER;
    ALTER TABLE plays ADD COLUMN skipped INTEGER;`);
  await c.batch(
    [
      ...F1_TRACKS.map(([id, n, a, al, img, d]) => ({
        sql: "INSERT INTO tracks (id, name, artist, uri, album, album_image, duration_ms) VALUES (?, ?, ?, ?, ?, ?, ?)",
        args: [id, n, a, `spotify:track:${id}`, al, img, d],
      })),
      ...plays.map(([, t, at, ctx, sk]) => ({
        sql: "INSERT INTO plays (track_id, played_at, context_type, ctx_orphan, skipped) VALUES (?, ?, ?, 0, ?)",
        args: [t, at, ctx, sk],
      })),
      { sql: "INSERT INTO meta (key, value) VALUES ('owner_uid', ?)", args: [U] },
    ],
    "write",
  );
  c.close();
  return url;
}

async function q(url: string, sql: string, args: (string | number | null)[] = []) {
  const c = createClient({ url, intMode: "number" });
  const res = await c.execute({ sql, args });
  c.close();
  return res.rows.map((r) => ({ ...r })) as Record<string, unknown>[];
}

function run(url: string, script: string, args: string[] = [], user: string[] = ["--user", U]) {
  const r = spawnSync(process.execPath, [path.join(root, "scripts", script), ...args, ...user], {
    cwd: root,
    encoding: "utf8",
    env: processEnv({ PATH: process.env.PATH!, HOME: scratch, OWNER_UID: U, TURSO_DATABASE_URL: url, VERIFY_RECHECK_MS: "0" }),
  });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}
const fill = (url: string, args: string[] = []) => run(url, "fill-listened-ms.mjs", args);

/** verify-derived's last line for one check (the re-check line excluded), as lane8112-helpers reads it. */
function line(out: string, name: string): string {
  const ls = out.split("\n").filter((l) => l.startsWith(name.padEnd(17)) && !l.includes("re-checking"));
  return ls[ls.length - 1] ?? "";
}

const hasColumn = async (url: string) =>
  (await q(url, "PRAGMA table_info(plays)")).some((r) => r.name === "listened_ms");
const listened = async (url: string) =>
  (await q(url, "SELECT played_at AS at, listened_ms AS ms FROM plays ORDER BY played_at")).map((r) => [r.at, r.ms]);
const F1_EXPECTED = [...F1_PLAYS].sort((a, b) => a[2].localeCompare(b[2])).map((p) => [p[2], p[5]]);
const dirty = async (url: string) => (await q(url, "SELECT value FROM meta WHERE key = 'alltime_dirty'"))[0]?.value ?? null;
const setAlltime = (url: string, v: string) =>
  q(url, "INSERT INTO meta (key, value) VALUES ('alltime_stats', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", [v]);
const setMs = (url: string, at: string, ms: number | null) => q(url, "UPDATE plays SET listened_ms = ? WHERE played_at = ?", [ms, at]);

describe("lane 71481: fill-listened-ms.mjs on F1", { shuffle: false }, () => {
  let url = "";
  beforeAll(async () => {
    url = await makeStore("f1");
  });

  it("refuses a run without --user (script-user.mjs), before opening anything", () => {
    const r = run(url, "fill-listened-ms.mjs", [], []);
    expect(r.status, r.out).toBe(2);
    expect(r.out).toContain("--user <uid> is required");
  });

  it("--dry-run on the column-less store counts 7 to fill and writes nothing (no column, no index, no dirty)", async () => {
    const r = fill(url, ["--dry-run"]);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("would fill 7, unchanged 0");
    expect(await hasColumn(url)).toBe(false);
    expect(await q(url, "SELECT name FROM sqlite_master WHERE name = 'idx_plays_listened_null'")).toEqual([]);
    expect(await dirty(url)).toBeNull();
  });

  it("verify-derived on the column-less store: listened_ms NOT-CACHED, exit 0", () => {
    const v = run(url, "verify-derived.mjs");
    expect(v.status, v.out).toBe(0);
    expect(line(v.out, "listened_ms"), v.out).toMatch(/^listened_ms\s+NOT-CACHED .*no listened_ms column/);
    expect(line(v.out, "listened_ms_sum"), v.out).toMatch(/^listened_ms_sum\s+NOT-CACHED/);
  });

  it("first run: adds the column and index, prints `filled 7, unchanged 0`, rows equal F1, sets alltime_dirty", async () => {
    const r = fill(url);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("filled 7, unchanged 0");
    expect(await hasColumn(url)).toBe(true);
    const idx = await q(url, "SELECT sql FROM sqlite_master WHERE name = 'idx_plays_listened_null'");
    expect(String(idx[0]?.sql).replace(/\s+/g, " ")).toBe(
      "CREATE INDEX idx_plays_listened_null ON plays (played_at) WHERE listened_ms IS NULL AND (context_type IS NULL OR context_type <> 'backfill')",
    );
    expect(await listened(url)).toEqual(F1_EXPECTED);
    expect(await dirty(url)).toBe("1");
    // The skip verdicts are not the script's: they stay as the store had them.
    expect((await q(url, "SELECT skipped FROM plays ORDER BY played_at")).map((r) => r.skipped)).toEqual(
      [...F1_PLAYS].sort((a, b) => a[2].localeCompare(b[2])).map((p) => p[4]),
    );
  });

  it("second run: `filled 0, unchanged 7`, rows unchanged", async () => {
    await q(url, "DELETE FROM meta WHERE key = 'alltime_dirty'");
    const r = fill(url);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("filled 0, unchanged 7");
    expect(await listened(url)).toEqual(F1_EXPECTED);
    expect(await dirty(url)).toBe("1");
  });

  it("verify-derived: listened_ms OK; the sum NOT-CACHED with no alltime_stats row, OK once it holds 1380000", async () => {
    const v0 = run(url, "verify-derived.mjs");
    expect(line(v0.out, "listened_ms"), v0.out).toMatch(/^listened_ms\s+OK\s+7 plays agree/);
    expect(line(v0.out, "listened_ms_sum"), v0.out).toMatch(/^listened_ms_sum\s+NOT-CACHED .*\b1380000\b/);
    await setAlltime(url, F1_ALLTIME);
    const v = run(url, "verify-derived.mjs");
    expect(v.status, v.out).toBe(0);
    expect(line(v.out, "listened_ms"), v.out).toMatch(/^listened_ms\s+OK/);
    expect(line(v.out, "listened_ms_sum"), v.out).toMatch(/^listened_ms_sum\s+OK\s+.*\b1380000\b/);
    expect(line(v.out, "alltime_stats"), v.out).toMatch(/^alltime_stats\s+OK/);
  });

  it("verify-derived with p5's value set to 1: listened_ms FAIL naming p5's played_at, exit 1", async () => {
    await setMs(url, P5_AT, 1);
    try {
      const v = run(url, "verify-derived.mjs");
      expect(v.status, v.out).toBe(1);
      expect(line(v.out, "listened_ms"), v.out).toMatch(/^listened_ms\s+FAIL\s+1 of 7 plays/);
      expect(line(v.out, "listened_ms"), v.out).toContain(`played_at=${P5_AT} track=tC stored=1 live=600000`);
      expect(line(v.out, "listened_ms_sum"), v.out).toMatch(/^listened_ms_sum\s+FAIL .*stored=1380000/);
    } finally {
      await setMs(url, P5_AT, 600000);
    }
  });

  it("p5 +1 and p6 -1 (sum unchanged): the per-row check FAILs on both rows while the sum stays OK", async () => {
    await setMs(url, P5_AT, 600001);
    await setMs(url, P6_AT, 199999);
    try {
      const v = run(url, "verify-derived.mjs");
      expect(v.status, v.out).toBe(1);
      expect(line(v.out, "listened_ms_sum"), v.out).toMatch(/^listened_ms_sum\s+OK/);
      const l = line(v.out, "listened_ms");
      expect(l, v.out).toMatch(/^listened_ms\s+FAIL\s+2 of 7 plays/);
      expect(l).toContain(`played_at=${P5_AT} track=tC stored=600001 live=600000`);
      expect(l).toContain(`played_at=${P6_AT} track=tA stored=199999 live=200000`);
    } finally {
      await setMs(url, P5_AT, 600000);
      await setMs(url, P6_AT, 200000);
    }
  });

  // Lane 71530 (finding 71480-1, decided by lane 71590): the pending row is an OK with its count, no
  // longer a FAIL; the run still exits 1 because the sum leaves p5's 600000 out of the stored 1380000.
  it("a pending NULL is an OK with the count of pending rows, the sum FAILs; the fill writes only that row", async () => {
    await setMs(url, P5_AT, null);
    const v = run(url, "verify-derived.mjs");
    expect(v.status, v.out).toBe(1);
    expect(line(v.out, "listened_ms"), v.out).toMatch(/^listened_ms\s+OK\s+6 plays agree \| 1 pending \(NULL\) of 7 plays$/);
    expect(line(v.out, "listened_ms_sum"), v.out).toMatch(/^listened_ms_sum\s+FAIL\s+SUM\(listened_ms\)=780000 .*stored=1380000$/);
    const dry = fill(url, ["--dry-run"]);
    expect(dry.out).toContain("would fill 1, unchanged 6");
    expect((await q(url, "SELECT listened_ms AS ms FROM plays WHERE played_at = ?", [P5_AT]))[0].ms).toBeNull();
    const r = fill(url);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("filled 1, unchanged 6");
    expect(await listened(url)).toEqual(F1_EXPECTED);
    const v2 = run(url, "verify-derived.mjs");
    expect(v2.status, v2.out).toBe(0);
  });

  it("a catalog row's NULL is never a pending row, and the fill leaves it NULL", async () => {
    const v = run(url, "verify-derived.mjs");
    expect(line(v.out, "listened_ms"), v.out).toMatch(/^listened_ms\s+OK\s+7 plays agree/);
    expect((await q(url, "SELECT listened_ms AS ms FROM plays WHERE context_type = 'backfill'"))[0].ms).toBeNull();
  });
});

describe("lane 71481: fill-listened-ms.mjs batches at most 500 statements", () => {
  // Lane 71492 (Codex review items 5 and 8): every batch now carries alltime_dirty and its months'
  // version bump, so 498 UPDATEs a batch: 1,201 UPDATEs plus 3 bumps and 3 flags in 3 batches.
  it("1,201 plays (alltime_dirty and the version bump ride every batch): 3 batches, each value the chain's", async () => {
    // One track of 200 s played every 100 s: the first play ran in full, every other one 100 s.
    const plays: typeof F1_PLAYS = Array.from({ length: 1201 }, (_, i) => [
      `x${i}`,
      "tA",
      new Date(Date.parse("2026-12-01T00:00:00.000Z") + i * 100_000).toISOString(),
      null,
      0,
      null,
    ]);
    const url = await makeStore("many", plays);
    const r = fill(url);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("filled 1201, unchanged 0");
    expect(r.out).toContain("1207 statements in 3 batches of at most 500");
    const got = await q(url, "SELECT listened_ms AS ms, COUNT(*) AS n FROM plays GROUP BY listened_ms ORDER BY ms");
    expect(got).toEqual([
      { ms: 100000, n: 1200 },
      { ms: 200000, n: 1 },
    ]);
  }, 60_000);
});
