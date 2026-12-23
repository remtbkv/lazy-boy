// Lane 70240 (finding 70209-5, ported from lane 70209's audit): scripts/backfill-scan.mjs had no
// test past its --user check. It runs here as a child process on this file's throwaway store
// (TURSO_DATABASE_URL = the scratch file, HOME = the helpers' scratch folder, so the backups land
// there), on a Scan folder of exactly 70 playlists plus two that must not match. The control runs
// on the empty store: the script must stop at its 70-playlist check before any insert.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { ownerStore } from "./owner-store";
import { play, q, runScript, scratch } from "./lane8112-helpers";

const owner = ownerStore();

// Each case starts from an empty history, so the control holds in any order (finding 70408-1,
// lane 70450): the plays and playlists the scripts read, and the meta keys they read or write
// past the four open keys. The schema is created first, as the controls do.
beforeEach(async () => {
  await owner.recomputeAllTimeStats();
  for (const t of ["plays", "playlist_tracks", "playlists"]) await q(`DELETE FROM ${t}`);
  await q("DELETE FROM meta WHERE key IN ('alltime_stats', 'alltime_at', 'home_payload')");
});
const SENTINEL = "2026-05-30T00:00:00.000Z";
const tr = (id: string) => ({ id, artist: "Artist", title: `Song ${id}`, uri: `spotify:track:${id}`, durationMs: 200_000 });

describe("backfill-scan (lane 70240)", () => {
  it("control: refuses --run when the Scan folder is not 70 playlists, and inserts nothing", async () => {
    await owner.recomputeAllTimeStats(); // creates the schema; no playlists, no plays
    const r = runScript("backfill-scan.mjs", ["--run"], { db: false });
    expect(r.out).toContain("Scan playlists matched: 0 (expect 70)");
    expect(r.out).toContain("playlist match count changed");
    expect(r.status, r.out).not.toBe(0);
    expect(await q("SELECT COUNT(*) AS n FROM plays")).toEqual([{ n: 0 }]);
  }, 60_000);

  it("backfills one sentinel play per never-played Scan track, bumps write_seq, drops the payload, and re-runs as a no-op", async () => {
    const names = [
      ...Array.from({ length: 68 }, (_, i) => `Cleaned: Mix ${i}`),
      "Someone - others",
      "test",
      "Cleanup", // starts with "clean" but has no colon: not in the Scan folder
      "Mine",
    ];
    for (const [i, name] of names.entries()) {
      await owner.upsertStoredPlaylist({ id: `pl${i}`, name, ownerId: "me", image: null, trackCount: 0 });
    }
    await owner.storePlaylistTracks("pl0", [tr("a"), tr("b")]);
    await owner.storePlaylistTracks("pl1", [tr("b")]);
    await owner.storePlaylistTracks("pl70", [tr("c")]); // "Cleanup": never backfilled
    await owner.recordPlays([play("a", "2026-07-01T10:00:00.000Z")]);
    await owner.rebuildHomePayload();
    expect(await q("SELECT key FROM meta WHERE key = 'home_payload'")).toHaveLength(1);
    const seq = Number((await q("SELECT value FROM meta WHERE key = 'write_seq'"))[0].value);

    const dry = runScript("backfill-scan.mjs", [], { db: false });
    expect(dry.status, dry.out).toBe(0);
    expect(dry.out).toContain("Scan playlists matched: 70");
    expect(dry.out).toContain("1 already have plays; 1 to backfill");
    expect(await q("SELECT track_id FROM plays WHERE track_id = 'b'")).toEqual([]);
    // The dry run leaves meta alone too: the payload stays and write_seq does not move (finding 70408-2).
    expect(await q("SELECT key FROM meta WHERE key = 'home_payload'")).toHaveLength(1);
    expect(Number((await q("SELECT value FROM meta WHERE key = 'write_seq'"))[0].value)).toBe(seq);
    // The backup, written on the dry run too (finding 71401-2, lane 71642): one file per Scan
    // playlist plus MANIFEST.txt, under the child's HOME (the helpers' scratch folder).
    const backup = path.join(scratch, "Downloads", "lazyboy-scan-backup");
    expect(readdirSync(backup)).toHaveLength(71);
    expect(readFileSync(path.join(backup, "Cleaned_ Mix 0.txt"), "utf8")).toBe("Song a\tArtist\ta\nSong b\tArtist\tb\n");
    const manifest = readFileSync(path.join(backup, "MANIFEST.txt"), "utf8");
    expect(manifest).toContain("\n2\tCleaned: Mix 0\n");
    expect(manifest).toContain("\n2 unique tracks across 70 playlists\n");

    const run =runScript("backfill-scan.mjs", ["--run"], { db: false });
    expect(run.status, run.out).toBe(0);
    expect(run.out).toContain("Inserted 1 backfill plays");
    expect(
      await q("SELECT track_id, played_at, context_type, ctx_orphan FROM plays WHERE played_at = ? ORDER BY track_id", [SENTINEL]),
    ).toEqual([{ track_id: "b", played_at: SENTINEL, context_type: "backfill", ctx_orphan: 0 }]);
    expect(await q("SELECT track_id FROM plays WHERE track_id IN ('a', 'c')")).toEqual([{ track_id: "a" }]);
    expect(Number((await q("SELECT value FROM meta WHERE key = 'write_seq'"))[0].value)).toBe(seq + 1);
    expect(await q("SELECT key FROM meta WHERE key = 'home_payload'")).toEqual([]);

    const again = runScript("backfill-scan.mjs", ["--run"], { db: false });
    expect(again.out).toContain("2 already have plays; 0 to backfill");
  }, 60_000);
});
