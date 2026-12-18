// Lane 71398, findings 71352-1 to 71352-5 (lane 71352's seeded mutant sample of scripts/verify-derived.mjs):
// one case per line no test reached, each run as a child process on this file's throwaway store
// (tests/setup.ts, tests/lane8112-helpers.ts), never another URL: --demo corrupts its store on purpose.
//   71352-1  main's finally replay `await r();` (the crash backstop for `await corrupt();`, which sits outside
//            corruptionCase's try): a ctx_orphan write that lands while its call rejects is undone there alone.
//   71352-2  doRestore's `if (restored) return;`: a clean --demo writes alltime_stats twice, never a third time.
//   71352-3  main's catch `exitCode = 1;`: a stopped --demo exits 1.
//   71352-4  checkAllTimeStats's not-JSON `return { name: "alltime_stats", status: "FAIL", ... }`.
//   71352-5  demo's `if (atOriginal === null) throw new DemoStop("[demo b] ...")`.
// Each case restores what it planted, so the cases hold in any order.
import { beforeAll, describe, expect, it } from "vitest";
import { ownerStore } from "./owner-store";
import { play, q, runScript, verifyLine } from "./lane8112-helpers";

const owner = ownerStore();
const D = "2026-07-12";
const vd = (args: string[] = []) => runScript("verify-derived.mjs", args, { db: false });
const meta = async (key: string) => (await q("SELECT value FROM meta WHERE key = ?", [key]))[0]?.value as string | undefined;

// tests/lane8112-verify-derived-known-answer.test.ts's fixture, built by the app's own write paths.
beforeAll(async () => {
  await owner.upsertStoredPlaylist({ id: "pl1", name: "Mix", ownerId: "me", image: null, trackCount: 2 });
  await owner.storePlaylistTracks("pl1", [
    { id: "in1", artist: "Artist", title: "Song in1", uri: "spotify:track:in1", durationMs: 200_000 },
    { id: "in2", artist: "Artist", title: "Song in2", uri: "spotify:track:in2", durationMs: 200_000 },
  ]);
  const ctx = (r: ReturnType<typeof play>) => ({ ...r, contextType: "playlist", contextUri: "spotify:playlist:pl1" });
  await owner.recordPlays([ctx(play("in1", `${D}T10:00:00.000Z`, 200_000))]); // member: not orphan
  await owner.recordPlays([ctx(play("out", `${D}T10:00:30.000Z`, 200_000))]); // not a member: orphan, and a skip
  await owner.recordPlays([play("in2", `${D}T10:04:00.000Z`, 200_000)]);
  await owner.recordPlays([play("in1", `${D}T12:00:00.000Z`, 200_000)]); // the tick that rules pending verdicts
  await owner.recomputeAllTimeStats();
  await owner.recomputeUniqueSongCount();
  const clean = vd();
  expect(clean.status, clean.out).toBe(0);
}, 120_000);

describe("lane 71398: verify-derived --demo backstop, restore guard, exit status and named failures", () => {
  it("71352-1: a ctx_orphan corruption that lands while its call rejects is put back by main's finally replay", async () => {
    const pick = (await q("SELECT id, ctx_orphan AS flag FROM plays WHERE ctx_orphan IS NOT NULL ORDER BY played_at DESC LIMIT 1"))[0];
    const id = Number(pick.id);
    const flag = Number(pick.flag);
    // RAISE(FAIL) aborts the statement but keeps the row it already changed: the write lands, the call rejects.
    await q(
      `CREATE TRIGGER lane71398_reject AFTER UPDATE OF ctx_orphan ON plays WHEN NEW.id = ${id} AND NEW.ctx_orphan = ${1 - flag} BEGIN SELECT RAISE(FAIL, 'lane71398: write landed, call rejected'); END`,
    );
    try {
      const r = vd(["--demo"]);
      expect(r.out).toContain(`[demo c] corrupt plays.ctx_orphan for id=${id}`);
      expect(r.out).toContain("ERROR: SQLITE_CONSTRAINT: lane71398: write landed, call rejected");
      expect(r.status, r.out).toBe(1);
      const now = Number((await q("SELECT ctx_orphan AS f FROM plays WHERE id = ?", [id]))[0].f);
      expect(now, r.out).toBe(flag);
    } finally {
      await q("DROP TRIGGER lane71398_reject");
      await q("UPDATE plays SET ctx_orphan = ? WHERE id = ?", [flag, id]);
    }
  }, 60_000);

  it("71352-2: a clean --demo writes meta.alltime_stats exactly twice (corrupt, restore); the replay writes nothing", async () => {
    const at = await meta("alltime_stats");
    await q("CREATE TABLE lane71398_log (v TEXT)");
    await q(
      "CREATE TRIGGER lane71398_meta AFTER UPDATE ON meta WHEN NEW.key = 'alltime_stats' BEGIN INSERT INTO lane71398_log VALUES (NEW.value); END",
    );
    try {
      const r = vd(["--demo"]);
      expect(r.status, r.out).toBe(0);
      expect(r.out).toContain("demo: verifier failed on all 4 injected corruptions and passes on clean data");
      const log = (await q("SELECT v FROM lane71398_log ORDER BY rowid")).map((x) => x.v);
      expect(log.length, r.out).toBe(2);
      expect(JSON.parse(log[0] as string).plays).toBe(JSON.parse(at!).plays + 1);
      expect(log[1]).toBe(at);
    } finally {
      await q("DROP TRIGGER lane71398_meta");
      await q("DROP TABLE lane71398_log");
    }
  }, 60_000);

  it("71352-3: --demo on a store whose alltime_stats plays is one over the true count stops and exits 1", async () => {
    const at = (await meta("alltime_stats"))!;
    const planted = JSON.stringify({ ...JSON.parse(at), plays: JSON.parse(at).plays + 1 });
    await q("UPDATE meta SET value = ? WHERE key = 'alltime_stats'", [planted]);
    try {
      const r = vd(["--demo"]);
      expect(r.out).toContain("STOPPED: [demo a] clean verification FAILED");
      expect(r.out).not.toContain("[demo b]");
      expect(r.status, r.out).toBe(1);
      expect(await meta("alltime_stats")).toBe(planted);
    } finally {
      await q("UPDATE meta SET value = ? WHERE key = 'alltime_stats'", [at]);
    }
  }, 60_000);

  it("71352-4: a non-JSON alltime_stats is a named FAIL and the other checks still report", async () => {
    const at = (await meta("alltime_stats"))!;
    await q("UPDATE meta SET value = 'garbage' WHERE key = 'alltime_stats'");
    try {
      const r = vd();
      expect(verifyLine(r.out, "alltime_stats"), r.out).toMatch(/^alltime_stats\s+FAIL\s+stored value is not JSON: garbage$/);
      for (const n of ["unique_song_count", "ctx_orphan", "skipped", "listened_ms"]) {
        expect(verifyLine(r.out, n), r.out).toMatch(new RegExp(`^${n}\\s+OK`));
      }
      // checkListenedSum reads the same row and names the same cause.
      expect(verifyLine(r.out, "listened_ms_sum"), r.out).toMatch(/^listened_ms_sum\s+FAIL\s+alltime_stats is not JSON: garbage$/);
      expect(r.out).not.toContain("ERROR:");
      expect(r.status, r.out).toBe(1);
    } finally {
      await q("UPDATE meta SET value = ? WHERE key = 'alltime_stats'", [at]);
    }
  }, 60_000);

  it("71352-5: --demo with no alltime_stats row stops at [demo b] with the named reason and exits 1", async () => {
    const at = (await meta("alltime_stats"))!;
    await q("DELETE FROM meta WHERE key = 'alltime_stats'");
    try {
      const r = vd(["--demo"]);
      expect(r.out).toContain("[demo a] PASS");
      expect(r.out).toContain("STOPPED: [demo b] meta.alltime_stats is absent — nothing to corrupt");
      expect(r.out).not.toContain("ERROR:");
      expect(r.status, r.out).toBe(1);
    } finally {
      await q("INSERT INTO meta (key, value) VALUES ('alltime_stats', ?)", [at]);
    }
  }, 60_000);
});
