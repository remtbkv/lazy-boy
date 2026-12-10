// Lane 8596 (findings 70114-2 and 70114-3, from lane 70114's audit): recordPlays committed tracks, plays,
// write_seq and last_sync in one batch, then ran two re-judgments decided from THIS call's diff: the
// identity orphan pass for renamed songs (`renamed`, from the pre-batch track read) and the out-of-order
// successor reset (`inserted` against the pre-batch `newestExisting`).
//   70114-2: a call cut off between the batch and those statements (a store error past store-fetch's
//   retries) is rerun with nothing inserted and nothing renamed, so neither ran again and a stale 0/1
//   verdict stayed for good (the 7994-4 shape on the play path; lane 8574 moved that UPDATE into the batch).
//   70114-3: when another harvest committed a newer play between this call's read and its batch, this
//   call's older play landed under it as a "tail append" and the newer play kept the verdict it was ruled
//   from the play before the gap.
// Both now run inside the batch: every inserted play's successor reset follows its INSERT, decided at
// commit, and the identity statements (identityOrphanStmts) ride the same batch.
//
// Real store (tests/setup.ts), no Spotify. The store error is a SQLite trigger that aborts one statement
// once (as tests/lane8574-library-sync-orphan-after-throw.test.ts does); the interleave wraps the store
// client's batch (as tests/orphan-scope.test.ts does) so harvest A's write waits while harvest B runs.
import { beforeEach, describe, expect, it, vi } from "vitest";

let beforeNextBatch: (() => Promise<void>) | null = null;
vi.mock("@libsql/client", async (orig) => {
  const real = (await orig()) as typeof import("@libsql/client");
  return {
    ...real,
    createClient: (cfg: Parameters<typeof real.createClient>[0]) => {
      const c = real.createClient(cfg);
      const batch = c.batch.bind(c);
      c.batch = (async (stmts: Parameters<typeof batch>[0], mode?: Parameters<typeof batch>[1]) => {
        const hook = beforeNextBatch;
        if (hook) {
          beforeNextBatch = null;
          await hook();
        }
        return batch(stmts, mode);
      }) as typeof c.batch;
      return c;
    },
  };
});

import { ORPHAN_PREDICATE } from "@/lib/db";
import { isSkip } from "@/lib/skip-rule";
import { ownerStore } from "./owner-store";
import { play, rawClient, resetStore, track, verdicts } from "./adversarial/helpers";

const store = ownerStore();
const D = "2026-12-08";
const ROAD = "spotify:playlist:ROAD";

async function blip(trigger: string, run: () => Promise<unknown>): Promise<string> {
  const c = await rawClient();
  await c.execute(trigger);
  const name = trigger.split(" ")[2];
  let err = "";
  try {
    await run();
  } catch (e) {
    err = String(e);
  } finally {
    await c.execute(`DROP TRIGGER ${name}`);
  }
  return err;
}

describe("70114-2a: an out-of-order play whose successor reset hits a store error", () => {
  beforeEach(resetStore);

  // A ends 10:00, C ends 10:10 (200 s songs): C ran in full. B, ending 10:09:30, arrives late:
  // C now ran 30 s of 200 s, a skip.
  const A = play("A", `${D}T10:00:00.000Z`, 200_000);
  const B = play("B", `${D}T10:09:30.000Z`, 200_000);
  const C = play("C", `${D}T10:10:00.000Z`, 200_000);
  const want = isSkip(B.playedAt, C.playedAt, 200_000);

  it("the rerun of the same harvest re-rules C", async () => {
    await store.recordPlays([A]);
    await store.recordPlays([C]);
    expect((await verdicts())[`C@${C.playedAt}`]).toBe(0);
    const err = await blip(
      "CREATE TRIGGER lane8596_reset BEFORE UPDATE OF skipped ON plays WHEN NEW.skipped IS NULL BEGIN SELECT RAISE(ABORT, 'store blip'); END",
      () => store.recordPlays([B]),
    );
    // The next tick: recently-played still holds B.
    const added = await store.recordPlays([B]);
    const v = await verdicts();
    console.log(`first call: ${err}; rerun added=${added}; verdicts=${JSON.stringify(v)}; C want=${want}`);
    expect(err).toContain("store blip");
    expect(want).toBe(1);
    // Red before lane 8596: the batch had committed B, the rerun inserted nothing, C stayed 0.
    expect(v[`C@${C.playedAt}`]).toBe(want);
  });

  it("control: nothing throws, C is re-ruled a skip", async () => {
    await store.recordPlays([A]);
    await store.recordPlays([C]);
    await store.recordPlays([B]);
    expect((await verdicts())[`C@${C.playedAt}`]).toBe(want);
  });
});

describe("70114-2b: a renamed song whose identity orphan pass hits a store error", () => {
  beforeEach(resetStore);

  async function verdict(at: string) {
    const c = await rawClient();
    const r = await c.execute({
      sql: `SELECT p.ctx_orphan AS stored, (${ORPHAN_PREDICATE}) AS truth FROM plays p WHERE p.played_at = ?`,
      args: [at],
    });
    return r.rows[0];
  }

  // Road is cached holding Y. X was played from Road under its own name: an orphan (1). Spotify then
  // renames X to Y's title and artist, so by identity X is in Road and the old play's verdict is 0.
  const T1 = `${D}T10:00:00.000Z`;
  const T2 = `${D}T11:00:00.000Z`;
  const fromRoad = { contextType: "playlist", contextUri: ROAD };
  const renamed = play("X", T2, 200_000, { ...fromRoad, name: "Song Y", artist: "Artist Y" });

  it("the rerun of the same harvest re-judges the old play", async () => {
    await store.storePlaylistTracks("ROAD", [track("Y")], "s1");
    await store.recordPlays([play("X", T1, 200_000, fromRoad)]);
    expect((await verdict(T1)).stored).toBe(1);
    const err = await blip(
      "CREATE TRIGGER lane8596_ident BEFORE UPDATE OF ctx_orphan ON plays WHEN OLD.ctx_orphan IS NOT NULL BEGIN SELECT RAISE(ABORT, 'store blip'); END",
      () => store.recordPlays([renamed]),
    );
    const added = await store.recordPlays([renamed]);
    const v = await verdict(T1);
    console.log(`first call: ${err}; rerun added=${added}; old play ctx_orphan stored=${v.stored} truth=${v.truth}`);
    expect(err).toContain("store blip");
    expect(v.truth).toBe(0);
    // Red before lane 8596: stored 1, so the old play's From stayed "—" though the song is in Road.
    expect(v.stored).toBe(v.truth);
  });

  it("control: nothing throws, the old play is re-judged 0", async () => {
    await store.storePlaylistTracks("ROAD", [track("Y")], "s1");
    await store.recordPlays([play("X", T1, 200_000, fromRoad)]);
    await store.recordPlays([renamed]);
    expect((await verdict(T1)).stored).toBe(0);
  });
});

describe("70114-3: harvest A's older play lands under harvest B's newer one", () => {
  beforeEach(resetStore);

  // P0 ended at 09:00. P1 ended 10:00:00 and P2 ended 10:00:30 (200 s songs), so P2 ran 30 s: a
  // skip. Harvest A holds P1 (fetched first); harvest B holds P2 only (P1 is past its window: the
  // 51st play back after a gap, shortened here to one play).
  const P0 = play("P0", `${D}T09:00:00.000Z`, 200_000);
  const P1 = play("P1", `${D}T10:00:00.000Z`, 200_000);
  const P2 = play("P2", `${D}T10:00:30.000Z`, 200_000);
  const want = isSkip(P1.playedAt, P2.playedAt, 200_000);

  it("B's play is re-ruled once A's older play lands before it", async () => {
    await store.recordPlays([P0]);
    // A reads the store (only P0), then its batch waits while B harvests and commits P2.
    beforeNextBatch = async () => {
      await store.recordPlays([P2]);
    };
    await store.recordPlays([P1]);
    // Both harvests run again on the next ticks; nothing new.
    await store.recordPlays([P1]);
    await store.recordPlays([P2]);
    const v = await verdicts();
    console.log(`verdicts=${JSON.stringify(v)}; P2 want=${want}`);
    expect(want).toBe(1);
    // Red before lane 8596: P2 stayed 0, ruled from P0 an hour earlier.
    expect(v[`P2@${P2.playedAt}`]).toBe(want);
  });

  it("control: the same plays in one order rule P2 a skip", async () => {
    await store.recordPlays([P0]);
    await store.recordPlays([P1]);
    await store.recordPlays([P2]);
    expect((await verdicts())[`P2@${P2.playedAt}`]).toBe(want);
  });

  it("the same play recorded by two overlapping harvests lands once and counts once", async () => {
    await store.recordPlays([P0]);
    let addedB = -1;
    beforeNextBatch = async () => {
      addedB = await store.recordPlays([P1, P2]);
    };
    const addedA = await store.recordPlays([P1, P2]);
    const v = await verdicts();
    console.log(`addedA=${addedA} addedB=${addedB} verdicts=${JSON.stringify(v)}`);
    expect(addedA + addedB).toBe(2);
    expect(Object.keys(v)).toHaveLength(3);
    expect(v[`P2@${P2.playedAt}`]).toBe(want);
  });
});
