// Lane 71492 (P2 hardening, Codex review of Dec 18, the scripts' halves of items 1, 5 and 8, and item 15's
// fill case; the director's CODEX_REVIEW_0835.md): scripts/fill-listened-ms.mjs and
// scripts/verify-derived.mjs run as child processes on throwaway stores built as
// tests/lane71481-fill-listened-ms.test.ts builds them (db.ts's CORE_SCHEMA plus the pre-P2 columns).
//   1. The fill read the chain, then wrote each row by id alone: a writer that landed a play before a
//      row and ruled it anew between the read and the write lost its value to the fill's stale one.
//   5. The fill set alltime_dirty only in its last batch, so a run cut off after an earlier batch left
//      changed rows with the flag clear; and verify-derived read SUM(listened_ms) and alltime_stats in
//      two statements, so a harvest landing between them made a consistent store FAIL.
//   8. The fill changed what a history segment's body shows (listenedS) without moving its version.
//  15. F1 cannot tell a fill that drops skipped plays from the chain from the right one (both gaps after
//      p4 exceed the 10-minute cap); a below-cap case (120 s against 150 s) can.
// The competing writer in item 1 is a SQLite trigger that fires on the fill's first UPDATE, inside its
// first batch, before the stale UPDATE of the row it re-rules: the same store state as a harvest that
// committed between the fill's read and that batch. The cut-off in item 5 is a trigger that aborts one
// UPDATE of the second batch. The mid-check writer in item 5 is tests/lane71492-verify-interleave-preload.mjs.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createClient } from "@libsql/client";
import { afterAll, describe, expect, it } from "vitest";
import { processEnv } from "./child-env";

const root = path.resolve(__dirname, "..");
const scratch = mkdtempSync(path.join(tmpdir(), "lb71492-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const U = "aaaaaaaaaaaa";

type TrackRow = [string, string, string, string | null, string | null, number | null];
type PlayRow = [string, string, string, string | null, number, number | null];
const F1_TRACKS: TrackRow[] = [
  ["tA", "Song A", "Artist 1", "Album X", "https://i.scdn.co/image/a", 200000],
  ["tB", "Song B", "Artist 2", "Album Y", "https://i.scdn.co/image/b", 180000],
  ["tC", "Song C", "Artist 1", "Album X", "https://i.scdn.co/image/a", null],
  ["tK", "Song K", "Artist 3", null, null, 240000],
];
// [name, track, played_at, context_type, skipped, listened_ms the fill must write]
const F1_PLAYS: PlayRow[] = [
  ["p1", "tA", "2026-10-31T23:50:00.000Z", null, 0, 200000],
  ["p2", "tB", "2026-10-31T23:53:00.000Z", null, 0, 180000],
  ["p3", "tA", "2026-11-01T00:00:30.000Z", null, 0, 200000],
  ["p4", "tB", "2026-11-01T00:01:00.000Z", null, 1, 30000],
  ["p5", "tC", "2026-11-01T00:12:00.000Z", null, 0, 600000],
  ["p6", "tA", "2026-11-15T10:00:00.000Z", null, 0, 200000],
  ["p7", "tA", "2026-11-15T10:00:03.000Z", null, 1, 0],
  ["k1", "tK", "2026-05-30T00:00:00.000Z", "backfill", 0, null],
];
const P1_AT = "2026-10-31T23:50:00.000Z";
const P6_AT = "2026-11-15T10:00:00.000Z";
const F1_ALLTIME = JSON.stringify({ plays: 5, uniqueTracks: 3, durationMs: 1380000, since: P1_AT });

async function makeStore(name: string, plays: PlayRow[] = F1_PLAYS, tracks: TrackRow[] = F1_TRACKS): Promise<string> {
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
      ...tracks.map(([id, n, a, al, img, d]) => ({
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

function run(url: string, script: string, args: string[] = [], nodeArgs: string[] = []) {
  const r = spawnSync(process.execPath, [...nodeArgs, path.join(root, "scripts", script), ...args, "--user", U], {
    cwd: root,
    encoding: "utf8",
    env: processEnv({ PATH: process.env.PATH!, HOME: scratch, OWNER_UID: U, TURSO_DATABASE_URL: url, VERIFY_RECHECK_MS: "0" }),
  });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}
const fill = (url: string) => run(url, "fill-listened-ms.mjs");
function line(out: string, name: string): string {
  const ls = out.split("\n").filter((l) => l.startsWith(name.padEnd(17)) && !l.includes("re-checking"));
  return ls[ls.length - 1] ?? "";
}
const dirty = async (url: string) => (await q(url, "SELECT value FROM meta WHERE key = 'alltime_dirty'"))[0]?.value ?? null;
const msAt = async (url: string, at: string) => (await q(url, "SELECT listened_ms AS ms FROM plays WHERE played_at = ?", [at]))[0]?.ms;
/** The segment rows as ensureSegmentSeqs seeds them (db.ts, P3): v 1 and each segment's row count. */
async function seedSegments(url: string): Promise<void> {
  await q(
    url,
    `INSERT INTO meta (key, value)
     SELECT 'seg_seq:' || seg, json_object('v', 1, 'n', COUNT(*))
     FROM (SELECT CASE WHEN context_type = 'backfill' THEN 'catalog' ELSE substr(played_at, 1, 7) END AS seg FROM plays)
     GROUP BY seg`,
  );
}
async function versions(url: string): Promise<Record<string, number>> {
  const rows = await q(url, "SELECT key, value FROM meta WHERE key LIKE 'seg_seq:%' ORDER BY key");
  return Object.fromEntries(rows.map((r) => [String(r.key).slice("seg_seq:".length), Number(JSON.parse(String(r.value)).v)]));
}

describe("71492 item 1 (the fill's half): a stale fill write never overwrites a newer derivation", () => {
  it("a harvest lands G (tB) at 09:58 between the fill's read and its batch and rules p6 from G: p6 keeps 120,000", async () => {
    const url = await makeStore("stale");
    // On the fill's first UPDATE (p1's), the competing writer's commit: G inserted ruled from p5 (a full
    // 180 s), p6 re-ruled from G (120 s of 200 s).
    await q(
      url,
      `CREATE TRIGGER lane71492_harvest AFTER UPDATE OF listened_ms ON plays WHEN NEW.played_at = '${P1_AT}'
       BEGIN
         INSERT INTO plays (track_id, played_at, ctx_orphan, skipped, listened_ms) VALUES ('tB', '2026-11-15T09:58:00.000Z', 0, 0, 180000);
         UPDATE plays SET listened_ms = 120000 WHERE played_at = '${P6_AT}';
       END`,
    );
    const r = fill(url);
    await q(url, "DROP TRIGGER lane71492_harvest");
    console.log(`71492 item 1 fill:\n${r.out}`);
    expect(r.status, r.out).toBe(0);
    expect(await msAt(url, "2026-11-15T09:58:00.000Z")).toBe(180000);
    expect(await msAt(url, P6_AT)).toBe(120000);
    // The rows nobody else touched got the chain's values.
    expect(await msAt(url, "2026-11-01T00:12:00.000Z")).toBe(600000);
    expect(r.out).toMatch(/1 changed since the read, left as stored/);
    // verify-derived agrees with every stored row of the new chain.
    const v = run(url, "verify-derived.mjs");
    expect(line(v.out, "listened_ms"), v.out).toMatch(/^listened_ms\s+OK\s+8 plays agree/);
  });
});

describe("71492 items 5 and 8: every committed fill batch sets alltime_dirty and moves its segments' versions", () => {
  // One track of 200 s played every 100 s from 2026-11-30 12:00Z: row 432 is the first in December.
  const many: PlayRow[] = Array.from({ length: 1201 }, (_, i) => [
    `x${i}`,
    "tA",
    new Date(Date.parse("2026-11-30T12:00:00.000Z") + i * 100_000).toISOString(),
    null,
    0,
    null,
  ]);
  const at700 = many[700][2];

  it("a run cut off in its second batch leaves the flag set and the first batch's months moved; the rerun completes", async () => {
    const url = await makeStore("cut", many);
    await seedSegments(url);
    expect(await versions(url)).toEqual({ "2026-11": 1, "2026-12": 1 });
    await q(
      url,
      `CREATE TRIGGER lane71492_cut BEFORE UPDATE OF listened_ms ON plays WHEN NEW.played_at = '${at700}'
       BEGIN SELECT RAISE(ABORT, 'lane 71492 cut-off'); END`,
    );
    const cut = fill(url);
    await q(url, "DROP TRIGGER lane71492_cut");
    const filled = Number((await q(url, "SELECT COUNT(listened_ms) AS n FROM plays"))[0].n);
    const flag = await dirty(url);
    const v1 = await versions(url);
    console.log(`71492 item 5 cut: exit ${cut.status}; rows filled ${filled}; dirty ${flag}; versions ${JSON.stringify(v1)}`);
    expect(cut.status).not.toBe(0);
    expect(cut.out).toContain("lane 71492 cut-off");
    expect(filled).toBeGreaterThan(0);
    expect(flag).toBe("1");
    expect(v1).toEqual({ "2026-11": 2, "2026-12": 2 });

    await q(url, "DELETE FROM meta WHERE key = 'alltime_dirty'");
    const rerun = fill(url);
    console.log(`71492 item 5 rerun:\n${rerun.out}`);
    expect(rerun.status, rerun.out).toBe(0);
    expect(rerun.out).toContain(`filled ${1201 - filled}, unchanged ${filled}`);
    expect(await dirty(url)).toBe("1");
    const got = await q(url, "SELECT listened_ms AS ms, COUNT(*) AS n FROM plays GROUP BY listened_ms ORDER BY ms");
    expect(got).toEqual([
      { ms: 100000, n: 1200 },
      { ms: 200000, n: 1 },
    ]);
    // The rerun wrote December rows only.
    const v2 = await versions(url);
    expect(v2["2026-11"]).toBe(2);
    expect(v2["2026-12"]).toBeGreaterThan(2);
  }, 60_000);

  it("on F1 with seeded segments: one run moves 2026-10 and 2026-11 once each, the catalog not at all; a run with nothing to write moves none", async () => {
    const url = await makeStore("segs");
    await seedSegments(url);
    expect(await versions(url)).toEqual({ "2026-10": 1, "2026-11": 1, catalog: 1 });
    const r = fill(url);
    expect(r.status, r.out).toBe(0);
    expect(await versions(url)).toEqual({ "2026-10": 2, "2026-11": 2, catalog: 1 });
    const again = fill(url);
    expect(again.out).toContain("filled 0, unchanged 7");
    expect(await versions(url)).toEqual({ "2026-10": 2, "2026-11": 2, catalog: 1 });
  });
});

describe("71492 item 5: verify-derived reads the sum and the stored totals in one snapshot", () => {
  it("a harvest committing a play and its totals after each SUM read: listened_ms_sum OK, exit 0", async () => {
    const url = await makeStore("snap");
    expect(fill(url).status).toBe(0);
    await q(url, "INSERT INTO meta (key, value) VALUES ('alltime_stats', ?)", [F1_ALLTIME]);
    const clean = run(url, "verify-derived.mjs");
    expect(line(clean.out, "listened_ms_sum"), clean.out).toMatch(/^listened_ms_sum\s+OK/);
    const preload = pathToFileURL(path.join(root, "tests", "lane71492-verify-interleave-preload.mjs")).href;
    const v = run(url, "verify-derived.mjs", [], ["--import", preload]);
    console.log(`71492 item 5 verify under a mid-check writer:\n${v.out}`);
    expect(v.out).toContain("[lane71492 preload] appended a play");
    expect(line(v.out, "listened_ms_sum"), v.out).toMatch(/^listened_ms_sum\s+OK/);
    expect(v.status, v.out).toBe(0);
  });
});

describe("71492 item 15: a skipped predecessor inside the cap", () => {
  // tL (300 s) ends 12:00:00; tB (180 s) ends 12:00:30, a skip (30 s); tL ends 12:02:30. From the skip
  // the last play ran 120 s; a chain that drops skipped plays would measure 150 s from the first.
  const tracks: TrackRow[] = [...F1_TRACKS, ["tL", "Song L", "Artist 4", null, null, 300000]];
  const plays: PlayRow[] = [
    ["x", "tL", "2026-12-01T12:00:00.000Z", null, 0, 300000],
    ["s", "tB", "2026-12-01T12:00:30.000Z", null, 1, 30000],
    ["y", "tL", "2026-12-01T12:02:30.000Z", null, 0, 120000],
  ];
  it("the fill writes 120,000 for the play after the skip, and verify-derived agrees", async () => {
    const url = await makeStore("belowcap", plays, tracks);
    const r = fill(url);
    expect(r.status, r.out).toBe(0);
    expect((await q(url, "SELECT listened_ms AS ms FROM plays ORDER BY played_at")).map((x) => x.ms)).toEqual([300000, 30000, 120000]);
    const v = run(url, "verify-derived.mjs");
    expect(line(v.out, "listened_ms"), v.out).toMatch(/^listened_ms\s+OK\s+3 plays agree/);
  });
});
