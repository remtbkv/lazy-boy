// Lane 70237 (finding 70209-3): the comparisons in scripts/verify-derived.mjs that the lane 8112
// known-answer suite leaves open, ported from lane 70209's hand-mutant test. Same fixture shape
// (the app's own write paths on this file's throwaway store), then one planted state per case,
// restored after: a stale `since` or `uniqueTracks` in alltime_stats, a unique_song_count stored
// BELOW the live count, a NULL ctx_orphan on a live orphan, and a case-variant song. The control
// runs the clean fixture and passes on every mutant the cases catch.
import { beforeAll, describe, expect, it } from "vitest";
import { ownerStore } from "./owner-store";
import { play, q, runScript, verifyLine } from "./lane8112-helpers";

const owner = ownerStore();
const D = "2026-07-12";
const NAMES = ["alltime_stats", "unique_song_count", "ctx_orphan", "skipped"];
const IN1 = { id: "in1", artist: "Artist", title: "Song in1", uri: "spotify:track:in1", durationMs: 200_000 };
const IN2 = { id: "in2", artist: "Artist", title: "Song in2", uri: "spotify:track:in2", durationMs: 200_000 };

function verify() {
  const r = runScript("verify-derived.mjs", [], { db: false });
  const lines = Object.fromEntries(NAMES.map((n) => [n, verifyLine(r.out, n)]));
  return { status: r.status, out: r.out, lines };
}

function expectOnly(v: ReturnType<typeof verify>, failing: string[]) {
  for (const n of NAMES) {
    expect(v.lines[n], v.out).toMatch(new RegExp(`^${n}\\s+${failing.includes(n) ? "FAIL" : "OK"}`));
  }
  expect(v.status, v.out).toBe(failing.length ? 1 : 0);
}

async function meta(key: string) {
  return (await q("SELECT value FROM meta WHERE key = ?", [key]))[0].value as string;
}

beforeAll(async () => {
  await owner.upsertStoredPlaylist({ id: "pl1", name: "Mix", ownerId: "me", image: null, trackCount: 2 });
  await owner.storePlaylistTracks("pl1", [IN1, IN2]);
  const ctx = (r: ReturnType<typeof play>) => ({ ...r, contextType: "playlist", contextUri: "spotify:playlist:pl1" });
  await owner.recordPlays([ctx(play("in1", `${D}T10:00:00.000Z`, 200_000))]); // member: not orphan
  await owner.recordPlays([ctx(play("out", `${D}T10:00:30.000Z`, 200_000))]); // orphan, and a skip
  await owner.recordPlays([play("in2", `${D}T10:04:00.000Z`, 200_000)]);
  await owner.recomputeAllTimeStats();
  await owner.recomputeUniqueSongCount();
}, 60_000);

describe("verify-derived comparisons (lane 70237, finding 70209-3)", () => {
  it("control: passes the clean fixture", async () => {
    const rows = await q("SELECT track_id AS t, ctx_orphan AS o, skipped AS s FROM plays ORDER BY played_at");
    expect(rows.map((r) => `${r.t}:${r.o}:${r.s}`)).toEqual(["in1:0:0", "out:1:1", "in2:0:0"]);
    expect(JSON.parse(await meta("unique_song_count")).n).toBe(2);
    expectOnly(verify(), []);
  }, 60_000);

  it.each([
    ["since", () => "2026-01-01T00:00:00.000Z"],
    ["uniqueTracks", (s: Record<string, unknown>) => (s.uniqueTracks as number) + 1],
  ] as const)("fails alltime_stats when only `%s` is stale", async (k, stale) => {
    const at = await meta("alltime_stats");
    const parsed = JSON.parse(at);
    try {
      await q("UPDATE meta SET value = ? WHERE key = 'alltime_stats'", [JSON.stringify({ ...parsed, [k]: stale(parsed) })]);
      const v = verify();
      expectOnly(v, ["alltime_stats"]);
      expect(v.lines.alltime_stats).toContain(`${k}: recomputed=`);
    } finally {
      await q("UPDATE meta SET value = ? WHERE key = 'alltime_stats'", [at]);
    }
  }, 60_000);

  it("fails a unique_song_count stored below the live count", async () => {
    const us = await meta("unique_song_count");
    try {
      await q("UPDATE meta SET value = ? WHERE key = 'unique_song_count'", [JSON.stringify({ ...JSON.parse(us), n: 1 })]);
      expectOnly(verify(), ["unique_song_count"]);
    } finally {
      await q("UPDATE meta SET value = ? WHERE key = 'unique_song_count'", [us]);
    }
  }, 60_000);

  it("reads a NULL ctx_orphan on a live orphan as pending, not a failure", async () => {
    try {
      await q("UPDATE plays SET ctx_orphan = NULL WHERE track_id = 'out'");
      const v = verify();
      expectOnly(v, []);
      expect(v.lines.ctx_orphan).toContain("NULLs: 1");
    } finally {
      await q("UPDATE plays SET ctx_orphan = 1 WHERE track_id = 'out'");
    }
  }, 60_000);

  it("counts a case-variant of a member as the same song, as db.ts does", async () => {
    // The same song as in1 under another id and case: one song by db.ts's lower() identity.
    const in1b = { id: "in1b", artist: "ARTIST", title: "SONG IN1", uri: "spotify:track:in1b", durationMs: 200_000 };
    try {
      await owner.storePlaylistTracks("pl1", [IN1, IN2, in1b]);
      expect(await owner.recomputeUniqueSongCount()).toBe(2);
      expectOnly(verify(), []);
    } finally {
      await owner.storePlaylistTracks("pl1", [IN1, IN2]);
      await owner.recomputeUniqueSongCount();
    }
  }, 60_000);
});
