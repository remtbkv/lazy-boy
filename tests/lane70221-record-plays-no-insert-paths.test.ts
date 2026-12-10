// Lane 70221 (findings 70156-2 and 70156-3, hand mutants M11, M16, M17 of lane 70156): two
// recordPlays paths that insert no play, which no test held.
//
// 70156-3 (M16/M17): a tick that lands no play but rewrites a `tracks` row (Spotify changed the album
// art or the name) must bump write_seq in its batch (src/lib/db.ts recordPlays,
// `if (changed) stmts.push(writeSeqStmt())`, `changed = stmts.length > 0`): every cached read keys on
// it, and with no play inserted the skip pass, whose own bump covers every insert, does not run.
// Dropping the bump, or bumping only from two statements up, passed every suite.
//
// 70156-2 (M11): a call cut off in the post-batch newOnly orphan pass leaves its new play's ctx_orphan
// NULL, which reads as non-orphan (db.ts sourceExpr), so the play shows its playlist as "From" though
// the playlist does not hold the song. Its rerun inserts nothing and runs the orphan pass only on
// `pending` (8600-1, `if (inserted || pending) await recomputeOrphanFlags(...)`); the 8600-1 test cuts
// the SKIP pass only, so dropping `|| pending` from the orphan line passed every suite.
//
// Real store (tests/setup.ts), no Spotify. The cut is a one-shot SQLite trigger, as
// tests/lane70147-record-plays-skip-pass-rerun-8600-1.test.ts.
import { beforeEach, describe, expect, it } from "vitest";
import { ownerStore } from "./owner-store";
import { play, rawClient, resetStore, track } from "./adversarial/helpers";

const store = ownerStore();
const D = "2026-12-08";

async function writeSeq(): Promise<number> {
  const c = await rawClient();
  const r = await c.execute("SELECT value FROM meta WHERE key = 'write_seq'");
  return Number(r.rows[0]?.value ?? 0);
}

async function orphanOf(trackId: string): Promise<number | null> {
  const c = await rawClient();
  const r = await c.execute({ sql: "SELECT ctx_orphan FROM plays WHERE track_id = ?", args: [trackId] });
  return r.rows[0].ctx_orphan === null ? null : Number(r.rows[0].ctx_orphan);
}

describe("70156-3: a tick that rewrites a track row and lands no play moves write_seq", () => {
  beforeEach(resetStore);
  const X = play("x", `${D}T10:00:00.000Z`, 200_000);

  it("control: an identical tick leaves write_seq alone", async () => {
    await store.recordPlays([X]);
    const before = await writeSeq();
    expect(await store.recordPlays([X])).toBe(0);
    expect(await writeSeq()).toBe(before);
  });

  it("new album art, no new play: write_seq moves", async () => {
    await store.recordPlays([X]);
    const before = await writeSeq();
    expect(await store.recordPlays([{ ...X, albumImage: "https://i.scdn.co/image/new" }])).toBe(0);
    expect(await writeSeq()).toBeGreaterThan(before);
  });
});

describe("70156-2: the rerun after a cut in the orphan pass gives the new play its verdict", () => {
  beforeEach(resetStore);
  // Playlist P holds only "other"; song x played from P is an orphan (1): no "From P".
  const X = play("x", `${D}T10:00:00.000Z`, 200_000, {
    contextType: "playlist",
    contextUri: "spotify:playlist:P",
  });

  it("control: the uncut call rules x an orphan", async () => {
    await store.storePlaylistTracks("P", [track("other")]);
    await store.recordPlays([X]);
    expect(await orphanOf("x")).toBe(1);
  });

  it("cut in the orphan pass, then the same harvest again", async () => {
    await store.storePlaylistTracks("P", [track("other")]);
    const c = await rawClient();
    await c.execute(
      "CREATE TRIGGER lane70221_orphan BEFORE UPDATE OF ctx_orphan ON plays WHEN NEW.ctx_orphan IS NOT NULL BEGIN SELECT RAISE(ABORT, 'store blip'); END",
    );
    let err = "";
    try {
      await store.recordPlays([X]);
    } catch (e) {
      err = String(e);
    } finally {
      await c.execute("DROP TRIGGER lane70221_orphan");
    }
    expect(err).toContain("store blip");
    expect(await orphanOf("x")).toBe(null);
    expect(await store.recordPlays([X])).toBe(0);
    expect(await orphanOf("x")).toBe(1);
  });
});
