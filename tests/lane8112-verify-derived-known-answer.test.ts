// Lane 8095, check (6): scripts/verify-derived.mjs on a fixture the app's own write paths build
// (recordPlays, storePlaylistTracks, recomputeAllTimeStats, recomputeUniqueSongCount), plus a
// backfill row and an imported row. Clean: exit 0, four OK lines. Then one planted mismatch of
// each kind at a time: exit 1, FAIL on that line alone. Then --demo on the scratch file.
import { describe, expect, it } from "vitest";
import { ownerStore } from "./owner-store";
import { exportRow, play, q, runScript, verifyLine, writeExport } from "./lane8112-helpers";

const owner = ownerStore();
const D = "2026-07-12";
const NAMES = ["alltime_stats", "unique_song_count", "ctx_orphan", "skipped"];

function verify() {
  const r = runScript("verify-derived.mjs", [], { db: false });
  const lines = Object.fromEntries(NAMES.map((n) => [n, verifyLine(r.out, n)]));
  return { status: r.status, out: r.out, lines };
}

function expectOnly(v: ReturnType<typeof verify>, failing: string | null, alsoFailing: string[] = []) {
  for (const n of NAMES) {
    if (n === failing || alsoFailing.includes(n)) expect(v.lines[n], v.out).toMatch(new RegExp(`^${n}\\s+FAIL`));
    else expect(v.lines[n], v.out).toMatch(new RegExp(`^${n}\\s+OK`));
  }
  expect(v.status, v.out).toBe(failing ? 1 : 0);
}

// The --demo case runs on the store the first case builds, so the cases keep file order (70793-2).
describe("verify-derived known answers", { shuffle: false }, () => {
  it("passes a clean store and fails exactly the planted kind, one at a time", async () => {
    await owner.upsertStoredPlaylist({ id: "pl1", name: "Mix", ownerId: "me", image: null, trackCount: 2 });
    await owner.storePlaylistTracks("pl1", [
      { id: "in1", artist: "Artist", title: "Song in1", uri: "spotify:track:in1", durationMs: 200_000 },
      { id: "in2", artist: "Artist", title: "Song in2", uri: "spotify:track:in2", durationMs: 200_000 },
    ]);
    const ctx = (r: ReturnType<typeof play>) => ({ ...r, contextType: "playlist", contextUri: "spotify:playlist:pl1" });
    await owner.recordPlays([ctx(play("in1", `${D}T10:00:00.000Z`, 200_000))]); // member: not orphan
    await owner.recordPlays([ctx(play("out", `${D}T10:00:30.000Z`, 200_000))]); // not a member: orphan, and a skip
    await owner.recordPlays([play("in2", `${D}T10:04:00.000Z`, 200_000)]);
    await q("INSERT INTO plays (track_id, played_at, context_type, ctx_orphan) VALUES ('in2', '2026-05-30T00:00:00.000Z', 'backfill', 0)");
    const dir = writeExport("vd", [exportRow("imp", `${D}T11:00:00Z`, 180_000)]);
    expect(runScript("import-extended-history.mjs", [dir, "--window", `${D}T10:30:00Z/${D}T12:00:00Z`]).out).toContain("1 inserted");
    await owner.recordPlays([play("in1", `${D}T12:00:00.000Z`, 200_000)]); // the tick that rules pending verdicts
    await owner.recomputeAllTimeStats();
    await owner.recomputeUniqueSongCount();
    const orphan = await q("SELECT track_id AS t, ctx_orphan AS o, skipped AS s FROM plays WHERE played_at LIKE ? ORDER BY played_at", [`${D}%`]);
    expect(orphan.map((r) => `${r.t}:${r.o}:${r.s}`)).toEqual(["in1:0:0", "out:1:1", "in2:0:0", "imp:0:0", "in1:0:0"]);

    expectOnly(verify(), null);

    const at = (await q("SELECT value FROM meta WHERE key = 'alltime_stats'"))[0].value as string;
    await q("UPDATE meta SET value = ? WHERE key = 'alltime_stats'", [JSON.stringify({ ...JSON.parse(at), durationMs: JSON.parse(at).durationMs + 1 })]);
    expectOnly(verify(), "alltime_stats");
    await q("UPDATE meta SET value = ? WHERE key = 'alltime_stats'", [at]);

    const us = (await q("SELECT value FROM meta WHERE key = 'unique_song_count'"))[0].value as string;
    expect(JSON.parse(us).n).toBe(2);
    await q("UPDATE meta SET value = ? WHERE key = 'unique_song_count'", [JSON.stringify({ ...JSON.parse(us), n: 3 })]);
    expectOnly(verify(), "unique_song_count");
    await q("UPDATE meta SET value = ? WHERE key = 'unique_song_count'", [us]);

    await q("UPDATE plays SET ctx_orphan = 0 WHERE track_id = 'out'");
    const vo = verify();
    expectOnly(vo, "ctx_orphan");
    expect(vo.lines.ctx_orphan).toContain("1 of 1 re-checked plays");
    await q("UPDATE plays SET ctx_orphan = 1 WHERE track_id = 'out'");

    await q("UPDATE plays SET skipped = 0 WHERE track_id = 'out'");
    const vs = verify();
    // A flipped verdict also moves the recomputed all-time totals (skipped plays drop out of
    // them, skip-rule.ts allTimeStats), so alltime_stats fails with it: a cascade, not noise.
    expectOnly(vs, "skipped", ["alltime_stats"]);
    expect(vs.lines.skipped).toContain("1 of 5 plays disagree");
    await q("UPDATE plays SET skipped = 1 WHERE track_id = 'out'");

    // A NULL verdict is pending, never a failure.
    await q("UPDATE plays SET skipped = NULL WHERE track_id = 'imp'");
    const vn = verify();
    expectOnly(vn, null);
    expect(vn.lines.skipped).toContain("NULLs: 1");
    await q("UPDATE plays SET skipped = 0 WHERE track_id = 'imp'");

    expectOnly(verify(), null);
  }, 120_000);

  it("--demo on the scratch file catches all four corruptions and restores each", () => {
    const r = runScript("verify-derived.mjs", ["--demo"], { db: false });
    console.log(r.out);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("demo: verifier failed on all 4 injected corruptions and passes on clean data");
    // The demo's unique_song_count case says it corrupts n to n + 1.
    expect(r.out).toMatch(/\[demo d\] corrupt meta\.unique_song_count .* -> \d+\n/);
  }, 60_000);
});
