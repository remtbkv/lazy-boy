// Lane 71254: verify-derived.mjs's report on a hand-made store built from db.ts's own schema.
// Known answers worked out by hand:
//   playlist_tracks hold Nine Inch Nails "Hurt" (t1), Johnny Cash "Hurt" (t2), "hurt" by "nine
//   inch nails" (t3, t1's song by letter case) and Artist "Song X" (t4), t1 twice: 3 songs
//   (n), 5 members. checkUniqueSongCount compares n only (:53).
//   plays (ended at): t4 10:00:00, t1 10:05:00 (300 s of a 300 s song), t2 10:05:30 (30 s of
//   220 s: a skip), t4 10:09:00 (210 s, capped at 200 s): 3 counted plays, 2 tracks, 700,000 ms,
//   since 10:00:00.
//   A planted mismatch prints the re-check line with the wait it sleeps: VERIFY_RECHECK_MS when
//   set, 2000 ms when unset (:31-33, commit 1565e8f8 "default 2000 ms").
// Lane 71284, finding 71254-2: lands the unset case alone, planting stored n 5 itself.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createClient } from "@libsql/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { processEnv } from "./child-env";

const root = path.resolve(__dirname, "..");
const scratch = mkdtempSync(path.join(tmpdir(), "lb71254-vd-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const VD = path.join(root, "scripts", "verify-derived.mjs");
const U = "aaaaaaaaaaaa";
const DB = `file:${path.join(scratch, "store.db")}`;

function schema(): string {
  const src = readFileSync(path.join(root, "src/lib/db.ts"), "utf8");
  const core = src.match(/const CORE_SCHEMA = `([\s\S]*?)`;/)![1];
  return `${core}
    ALTER TABLE contexts ADD COLUMN checked_at TEXT;
    ALTER TABLE plays ADD COLUMN ctx_orphan INTEGER;
    ALTER TABLE plays ADD COLUMN skipped INTEGER;`;
}

async function setMeta(key: string, value: string) {
  const c = createClient({ url: DB });
  await c.execute({
    sql: "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    args: [key, value],
  });
  c.close();
}

function run(env: Record<string, string> = { VERIFY_RECHECK_MS: "0" }) {
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [VD, "--user", U], {
    cwd: root,
    encoding: "utf8",
    env: processEnv({ PATH: process.env.PATH!, HOME: scratch, OWNER_UID: U, TURSO_DATABASE_URL: DB, ...env }),
  });
  return { status: r.status, stdout: r.stdout, out: `${r.stdout}${r.stderr}`, ms: Date.now() - t0 };
}

const ALLTIME = JSON.stringify({ plays: 3, uniqueTracks: 2, durationMs: 700_000, since: "2026-12-01T10:00:00.000Z" });

describe("lane 71254: verify-derived's report on a hand-made store", { shuffle: false }, () => {
  beforeAll(async () => {
    const c = createClient({ url: DB });
    await c.executeMultiple(schema());
    await c.batch(
      [
        "INSERT INTO tracks (id, name, artist, uri, duration_ms) VALUES ('t1', 'Hurt', 'Nine Inch Nails', 'spotify:track:t1', 300000)",
        "INSERT INTO tracks (id, name, artist, uri, duration_ms) VALUES ('t2', 'Hurt', 'Johnny Cash', 'spotify:track:t2', 220000)",
        "INSERT INTO tracks (id, name, artist, uri, duration_ms) VALUES ('t3', 'hurt', 'nine inch nails', 'spotify:track:t3', 300000)",
        "INSERT INTO tracks (id, name, artist, uri, duration_ms) VALUES ('t4', 'Song X', 'Artist', 'spotify:track:t4', 200000)",
        "INSERT INTO playlists (id, name) VALUES ('p1', 'One'), ('p2', 'Two')",
        "INSERT INTO playlist_tracks (playlist_id, position, track_id) VALUES ('p1', 0, 't1'), ('p1', 1, 't2'), ('p1', 2, 't3'), ('p2', 0, 't4'), ('p2', 1, 't1')",
        "INSERT INTO plays (track_id, played_at, ctx_orphan, skipped) VALUES ('t4', '2026-12-01T10:00:00.000Z', 0, 0)",
        "INSERT INTO plays (track_id, played_at, ctx_orphan, skipped) VALUES ('t1', '2026-12-01T10:05:00.000Z', 0, 0)",
        "INSERT INTO plays (track_id, played_at, ctx_orphan, skipped) VALUES ('t2', '2026-12-01T10:05:30.000Z', 0, 1)",
        "INSERT INTO plays (track_id, played_at, ctx_orphan, skipped) VALUES ('t4', '2026-12-01T10:09:00.000Z', 0, 0)",
        { sql: "INSERT INTO meta (key, value) VALUES ('owner_uid', ?)", args: [U] },
        { sql: "INSERT INTO meta (key, value) VALUES ('alltime_stats', ?)", args: [ALLTIME] },
        `INSERT INTO meta (key, value) VALUES ('unique_song_count', '{"n":3,"seq":1}')`,
      ],
      "write",
    );
    c.close();
  });

  it("VERIFY_RECHECK_MS unset: the re-check waits the 2000 ms default", async () => {
    await setMeta("unique_song_count", '{"n":5,"seq":1}');
    const r = run({});
    expect(r.status, r.out).toBe(1);
    expect(r.stdout).toContain("unique_song_count MISMATCH — re-checking in 2000ms (write may have been in flight)");
    expect(r.ms).toBeGreaterThanOrEqual(1900);
  });

  // Lane 71346, finding 71290-1: the only case that reads `re-checking in 0ms`, so the only pin that
  // verify-derived.mjs:33 reads VERIFY_RECHECK_MS at all (with `Number(2000)` every other test passes).
  it("VERIFY_RECHECK_MS 0: the re-check waits 0 ms", async () => {
    await setMeta("unique_song_count", '{"n":5,"seq":1}');
    const r = run();
    expect(r.status, r.out).toBe(1);
    expect(r.stdout).toContain("unique_song_count MISMATCH — re-checking in 0ms (write may have been in flight)");
  });
});
