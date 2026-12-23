// Lane 71323, finding 71284-1 (red at e499d0b8). getUniqueSongCount's catch says "Legacy
// plain-number value: adopt it and refresh in the background." (db.ts:2642 at 58a669ac, as are
// the cites below), but JSON.parse("3") is 3, not a throw (:2637), so `Number(parsed.n) || 0`
// (:2640) served a pre-JSON row as 0 until the recompute the read kicks (:2639) rewrote it as JSON. The same slip lane 71284 fixed in
// scripts/verify-derived.mjs (9332b6c7).
// Known answers: the library holds "Home" by Artist One and "Away" by Artist One, 2 songs, so the
// recompute writes n = 2. Case 1 stores the bare number "3": the read before the recompute answers
// 3, and the recompute it kicks still lands (the row then reads 2). Case 2, the control, stores
// {"n":5,"seq":null}: seq null matches the unset library_seq (resetStore deletes it, and the raw
// inserts below never bump it), so no recompute is kicked and the read answers 5.
import { beforeEach, describe, expect, it } from "vitest";
import { rawClient, resetStore, sleep } from "./adversarial/helpers";
import { ownerStore } from "./owner-store";

const owner = ownerStore();

async function library(): Promise<void> {
  const c = await rawClient();
  await c.batch(
    [
      {
        sql: "INSERT INTO playlists (id, name, owner_id, image, track_count, position) VALUES (?,?,?,?,?,?)",
        args: ["P0", "Mine", "me", null, 2, 0],
      },
      ...[
        ["h1", "Home"],
        ["a1", "Away"],
      ].flatMap(([id, name], i) => [
        {
          sql: "INSERT INTO tracks (id, name, artist, uri, duration_ms) VALUES (?,?,?,?,?)",
          args: [id, name, "Artist One", `spotify:track:${id}`, 200_000],
        },
        { sql: "INSERT INTO playlist_tracks (playlist_id, position, track_id) VALUES (?,?,?)", args: ["P0", i, id] },
      ]),
    ],
    "write",
  );
}

async function storeCount(value: string): Promise<void> {
  const c = await rawClient();
  await c.execute({
    sql: "INSERT INTO meta (key, value) VALUES ('unique_song_count', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    args: [value],
  });
}

async function storedCount(): Promise<string | null> {
  const c = await rawClient();
  const r = await c.execute("SELECT value FROM meta WHERE key = 'unique_song_count'");
  return r.rows[0] ? String(r.rows[0].value) : null;
}

describe("71284-1: getUniqueSongCount adopts a legacy plain-number count", () => {
  beforeEach(async () => {
    await resetStore();
    await library();
  });

  it("a bare number is served as the count before the recompute rewrites it", async () => {
    await storeCount("3");
    const first = await owner.getUniqueSongCount();
    // Wait for the kicked recompute to rewrite the row as JSON before asserting, so a red run
    // leaves no write in flight for the next case.
    let row = await storedCount();
    for (let i = 0; i < 200 && row === "3"; i++) {
      await sleep(25);
      row = await storedCount();
    }
    expect(first).toBe(3);
    expect(JSON.parse(row as string).n).toBe(2);
    expect(await owner.getUniqueSongCount()).toBe(2);
  });

  it("control: a JSON row still answers its n", async () => {
    await storeCount(JSON.stringify({ n: 5, seq: null, members: 5 }));
    expect(await owner.getUniqueSongCount()).toBe(5);
    expect(await storedCount()).toBe('{"n":5,"seq":null,"members":5}');
  });
});
