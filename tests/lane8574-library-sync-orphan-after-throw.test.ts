// Lane 8574 (finding 7994-4, from lane 7994's audit): the library sync is checkpointed per playlist, "an
// interrupted run just picks up the rest next time" (src/lib/playlists-sync.ts), and syncLibrary re-fetches a
// playlist only when its snapshot moved (src/lib/sync/library.ts). storePlaylistTracks wrote the new snapshot in
// its batch and re-judged the playlist's plays (the scoped orphan UPDATE) after it, so a store error in that
// UPDATE left the snapshot stored: the rerun skipped the playlist and a play whose song had left it kept
// ctx_orphan = 0, so Home kept naming the playlist as its "From". The UPDATE now runs inside the batch.
//
// Fake Spotify, real store. The store error is a SQLite trigger that aborts the orphan UPDATE once.
import { beforeEach, describe, expect, it } from "vitest";
import { syncLibrary } from "@/lib/sync/library";
import { ORPHAN_PREDICATE } from "@/lib/db";
import { ownerStore } from "./owner-store";
import { play, rawClient, resetStore, track } from "./adversarial/helpers";

const store = ownerStore();

function spotify(snapshot: string, ids: string[]) {
  const pl = { id: "PL", name: "Road", ownerId: "me", image: null, trackCount: ids.length, snapshot };
  return {
    me: async () => ({ id: "me" }),
    myPlaylistsAll: async () => [pl],
    savedTracksHead: async () => ({ total: 0, topAddedAt: null }),
    playlistTracks: async () => ids.map((id) => track(id)),
    savedTracks: async () => [],
    savedTracksPage: async () => {
      const tracks = [];
      return { tracks, total: tracks.length, topAddedAt: null, next: null };
    },
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const sync = (snapshot: string, ids: string[]) => syncLibrary(spotify(snapshot, ids) as any, store);

async function verdict() {
  const c = await rawClient();
  const r = await c.execute(
    `SELECT p.ctx_orphan AS stored, (${ORPHAN_PREDICATE}) AS truth FROM plays p WHERE p.track_id = 'A'`,
  );
  return r.rows[0];
}

async function writeSeq() {
  const c = await rawClient();
  return (await c.execute("SELECT value FROM meta WHERE key = 'write_seq'")).rows[0]?.value;
}

// Road holds A and B at s1, and A was played from Road: not an orphan.
async function seed() {
  await sync("s1", ["A", "B"]);
  await store.recordPlays([
    play("A", "2026-12-09T12:00:00.000Z", 200_000, { contextType: "playlist", contextUri: "spotify:playlist:PL" }),
  ]);
  expect((await verdict()).stored).toBe(0);
}

describe("7994-4: an interrupted library sync redoes a playlist's orphan re-judgment", () => {
  beforeEach(resetStore);

  it("A leaves Road and the orphan UPDATE blips once: the rerun re-judges A's play", async () => {
    await seed();
    const c = await rawClient();
    await c.execute(
      "CREATE TRIGGER lane8574_blip BEFORE UPDATE OF ctx_orphan ON plays WHEN NEW.ctx_orphan = 1 BEGIN SELECT RAISE(ABORT, 'store blip'); END",
    );
    let first = "";
    await sync("s2", ["B"]).catch((e) => (first = String(e)));
    await c.execute("DROP TRIGGER lane8574_blip");
    const snapAfterThrow = await store.getPlaylistSnapshot("PL");
    // The next tick: same Spotify state.
    await sync("s2", ["B"]);

    const v = await verdict();
    console.log(
      `first sync: ${first}; stored snapshot after it=${snapAfterThrow}; A's play ctx_orphan stored=${v.stored} truth=${v.truth}`,
    );
    expect(first).toContain("store blip");
    // Red at 8efa3b6: stored 0, truth 1 (the snapshot s2 was stored before the UPDATE threw).
    expect(v.truth).toBe(1);
    expect(v.stored).toBe(v.truth);
    expect(await store.getPlaylistSnapshot("PL")).toBe("s2");
    expect((await store.getPlaylistTracks("PL")).map((t) => t.id)).toEqual(["B"]);
  });

  it("control: nothing throws, the one sync flags A's play and stores s2", async () => {
    await seed();
    await sync("s2", ["B"]);
    const v = await verdict();
    expect(v.stored).toBe(1);
    expect(v.truth).toBe(1);
    expect(await store.getPlaylistSnapshot("PL")).toBe("s2");
  });

  it("an unchanged membership whose stored verdict is stale still flips it and moves write_seq", async () => {
    await seed();
    await sync("s2", ["B"]);
    const c = await rawClient();
    await c.execute("UPDATE plays SET ctx_orphan = 0 WHERE track_id = 'A'");
    const before = await writeSeq();
    // Same members, new snapshot: the batch diffs to no membership write, so it stamps no write_seq of its own.
    await store.storePlaylistTracks("PL", [track("B")], "s3");
    expect((await verdict()).stored).toBe(1);
    expect(Number(await writeSeq())).toBe(Number(before) + 1);
  });

  it("a steady re-store with nothing to flip leaves write_seq alone", async () => {
    await seed();
    await sync("s2", ["B"]);
    const before = await writeSeq();
    await store.storePlaylistTracks("PL", [track("B")], "s3");
    expect(await writeSeq()).toBe(before);
  });
});
