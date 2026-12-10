// Lane 8598 (finding 70116-2, from lane 70116's audit): storePlaylistTracks and storeSavedTracks computed
// `renamed` (store-diff.ts identityChanges) from the cached tracks rows, committed the renamed rows in
// their batch, and only then ran recomputeOrphanFlags({ identities: renamed }). A store error in that pass
// (past store-fetch's retries) left the rows renamed, so a rerun of the same write found no rename and
// never re-judged the plays whose song now matches (or no longer matches) a playlist under the new name.
// storePlaylistTracks also stored the snapshot in that batch, so the library sync's rerun skipped the
// playlist outright. The same class as 7994-4 ({ playlistIds }, moved into the batch by lane 8574) and
// 70114-2 (recordPlays, moved by lane 8596). Both writers now push identityOrphanStmts(renamed) into their
// batch, so a failed pass rolls the rename back with it and the rerun sees the rename again.
//
// Setup: playlist PL holds track X named "Old"; a play of track Y (another id, the same song as Spotify
// now names X: "New" by "Art") came from PL, so it is ruled orphan (PL had no "New"). Spotify renames X
// to "New"; the rename lands through another write (playlist Q, or Liked Songs). The identity pass must
// flip Y's play to non-orphan. Real store (tests/setup.ts), no Spotify; the store error is a SQLite
// trigger that aborts that UPDATE once (as tests/lane8596-record-plays-successor-reset-in-batch-70114-2-3.test.ts does).
import { beforeEach, describe, expect, it } from "vitest";
import { ORPHAN_PREDICATE } from "@/lib/db";
import { ownerStore } from "./owner-store";
import { play, rawClient, resetStore, track } from "./adversarial/helpers";

const store = ownerStore();
const X_OLD = track("X", { title: "Old", artist: "Art" });
const X_NEW = track("X", { title: "New", artist: "Art" });

async function setup() {
  await store.storePlaylists(
    [
      { id: "PL", name: "Road", ownerId: "me", image: null, trackCount: 1 },
      { id: "Q", name: "Other", ownerId: "me", image: null, trackCount: 1 },
    ],
    "me",
  );
  await store.storePlaylistTracks("PL", [X_OLD], "pl1");
  await store.storePlaylistTracks("Q", [X_OLD], "q1");
  await store.storeSavedTracks([X_OLD]);
  await store.recordPlays([
    play("Y", "2026-12-09T12:00:00.000Z", 200_000, {
      name: "New",
      artist: "Art",
      contextType: "playlist",
      contextUri: "spotify:playlist:PL",
    }),
  ]);
}

async function verdict() {
  const c = await rawClient();
  return (
    await c.execute(`SELECT p.ctx_orphan AS stored, (${ORPHAN_PREDICATE}) AS truth FROM plays p WHERE p.track_id = 'Y'`)
  ).rows[0];
}

async function writeSeq(): Promise<number> {
  const c = await rawClient();
  return Number((await c.execute("SELECT value FROM meta WHERE key = 'write_seq'")).rows[0]?.value ?? 0);
}

async function withBlipOnce(run: () => Promise<unknown>): Promise<string> {
  const c = await rawClient();
  await c.execute(
    "CREATE TRIGGER lane8598_blip BEFORE UPDATE OF ctx_orphan ON plays WHEN NEW.ctx_orphan = 0 BEGIN SELECT RAISE(ABORT, 'store blip'); END",
  );
  let err = "";
  await run().catch((e) => (err = String(e)));
  await c.execute("DROP TRIGGER lane8598_blip");
  return err;
}

describe("70116-2: a rename's identity pass rides the writer's batch", () => {
  beforeEach(resetStore);

  it("control: storePlaylistTracks with no blip flips Y's play and announces it", async () => {
    await setup();
    expect((await verdict()).stored).toBe(1);
    const seq = await writeSeq();
    await store.storePlaylistTracks("Q", [X_NEW], "q2");
    const v = await verdict();
    console.log(`[8598] control storePlaylistTracks stored=${v.stored} truth=${v.truth} write_seq ${seq}->${await writeSeq()}`);
    expect(v.stored).toBe(0);
    expect(v.truth).toBe(0);
    expect(await writeSeq()).toBeGreaterThan(seq);
  });

  it("control: storeSavedTracks with no blip flips Y's play and announces it", async () => {
    await setup();
    expect((await verdict()).stored).toBe(1);
    const seq = await writeSeq();
    await store.storeSavedTracks([X_NEW]);
    const v = await verdict();
    console.log(`[8598] control storeSavedTracks stored=${v.stored} truth=${v.truth} write_seq ${seq}->${await writeSeq()}`);
    expect(v.stored).toBe(0);
    expect(v.truth).toBe(0);
    expect(await writeSeq()).toBeGreaterThan(seq);
  });

  it("storePlaylistTracks (playlist Q carries the rename): the rerun re-judges", async () => {
    await setup();
    expect((await verdict()).stored).toBe(1);
    const err = await withBlipOnce(() => store.storePlaylistTracks("Q", [X_NEW], "q2"));
    // The rerun: same Spotify state (a page visit or the tracks route; the library sync would skip Q
    // if its snapshot q2 had been stored by the failed call).
    const snapAfterFail = await store.getPlaylistSnapshot("Q");
    await store.storePlaylistTracks("Q", [X_NEW], "q2");
    const v = await verdict();
    console.log(
      `[8598] storePlaylistTracks first="${err}" snapshot after fail=${snapAfterFail} Y's play ctx_orphan stored=${v.stored} truth=${v.truth}`,
    );
    expect(err).toContain("store blip");
    expect(v.stored).toBe(v.truth);
  });

  it("storeSavedTracks (Liked Songs carries the rename): the rerun re-judges", async () => {
    await setup();
    const err = await withBlipOnce(() => store.storeSavedTracks([X_NEW]));
    await store.storeSavedTracks([X_NEW]);
    const v = await verdict();
    console.log(`[8598] storeSavedTracks first="${err}" Y's play ctx_orphan stored=${v.stored} truth=${v.truth}`);
    expect(err).toContain("store blip");
    expect(v.stored).toBe(v.truth);
  });
});
