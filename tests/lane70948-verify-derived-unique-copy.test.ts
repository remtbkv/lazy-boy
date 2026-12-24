// Lane 70948, finding 70832-1 (from lane 70832's audit of the scripts' SQL copies). scripts/verify-derived.mjs
// says "the SQL below is copied and names its source", and its UNIQUE_SONG_SQL names db.ts
// recomputeUniqueSongCount(). 7842e30c turned db.ts's statement into a GROUP BY that also returns
// `members` (the sum of each song's membership count); the copy stayed the DISTINCT statement with
// `n` only. The copy is sliced out of the script at run time (the script needs the live store, so it is
// never run) and run beside db.ts's own recomputeUniqueSongCount on planted throwaway stores.
//
// F2 and F5 are lane 70832's pair: the same `n` (2) and different `members` (3 and 4), so the copy
// must return `members` too, not only the same `n`. verify-derived still compares `n` alone; whether it
// should check `members` is Rem's call (70832 For Rem 1).
//
// HURT (lane 70955, finding 70950-1) is two artists sharing a title, the store lane 70949's test plants:
// only grouping by artist as well as title counts it as two songs, so a copy that groups by title alone
// returns n 1 here, and F2, F5 and the empty store (one artist per title) cannot tell it apart.
import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { rawClient, resetStore } from "./adversarial/helpers";
import { ownerStore } from "./owner-store";

const owner = ownerStore();
const repo = path.resolve(__dirname, "..");
const read = (p: string) => fs.readFileSync(path.join(repo, p), "utf8");

function copySql(): string {
  const m = read("scripts/verify-derived.mjs").match(/const UNIQUE_SONG_SQL = `([\s\S]*?)`;/);
  if (!m) throw new Error("verify-derived.mjs: UNIQUE_SONG_SQL not found");
  return m[1];
}

function dbSql(): string {
  const src = read("src/lib/db.ts");
  const at = src.indexOf("async function recomputeUniqueSongCount");
  if (at < 0) throw new Error("db.ts: recomputeUniqueSongCount not found");
  const m = src.slice(at).match(/client\.execute\(\s*`([\s\S]*?)`/);
  if (!m) throw new Error("db.ts: recomputeUniqueSongCount's statement not found");
  return m[1];
}

const squash = (s: string) => s.replace(/\s+/g, " ").trim();

type Song = [id: string, artist: string, name: string];
type Member = [playlist: string, position: number, track: string];

async function plant(tracks: Song[], members: Member[]): Promise<void> {
  const c = await rawClient();
  await c.batch(
    [
      ...tracks.map(([id, artist, name]) => ({
        sql: "INSERT INTO tracks (id, name, artist, uri) VALUES (?, ?, ?, ?)",
        args: [id, name, artist, `spotify:track:${id}`],
      })),
      ...members.map(([pl, pos, track]) => ({
        sql: "INSERT INTO playlist_tracks (playlist_id, position, track_id) VALUES (?, ?, ?)",
        args: [pl, pos, track],
      })),
      // The user's own playlists (lane 72720: the count is own playlists plus Liked Songs, call 25 C).
      { sql: "INSERT OR REPLACE INTO meta (key, value) VALUES ('me_id', 'me')", args: [] },
      ...[...new Set(members.map(([pl]) => pl))].map((pl) => ({
        sql: "INSERT OR REPLACE INTO playlists (id, name, owner_id) VALUES (?, ?, 'me')",
        args: [pl, pl],
      })),
    ],
    "write",
  );
}

/** db.ts's { n, members } as recomputeUniqueSongCount stores them, and the copy's on the same store. */
async function both() {
  const c = await rawClient();
  await owner.recomputeUniqueSongCount();
  const stored = (await c.execute("SELECT value FROM meta WHERE key = 'unique_song_count'")).rows[0];
  const db = JSON.parse(String(stored.value)) as { n: number; members: number };
  const row = (await c.execute(copySql())).rows[0];
  const cp = { n: Number(row.n), members: row.members === undefined ? undefined : Number(row.members) };
  console.log(`[70948] db.ts n=${db.n} members=${db.members} | verify-derived n=${cp.n} members=${cp.members}`);
  return { db: { n: db.n, members: db.members }, cp };
}

const WATERLOO_TWICE: Song[] = [
  ["a", "ABBA", "Waterloo"],
  ["b", "abba", "WATERLOO"],
  ["c", "ABBA", "SOS"],
];

describe("70832-1: verify-derived's UNIQUE_SONG_SQL is db.ts recomputeUniqueSongCount's statement", () => {
  // The first run is the file's first store open (lane70191's note, 70475-18).
  beforeEach(resetStore, 60_000);

  it("the copy's text is db.ts's statement, whitespace aside", () => {
    expect(squash(copySql())).toBe(squash(dbSql()));
  });

  it("F2 one song under two ids by letter case, beside a second song: n 2, members 3, as db.ts", async () => {
    await plant(WATERLOO_TWICE, [
      ["p1", 0, "a"],
      ["p1", 1, "b"],
      ["p2", 0, "c"],
    ]);
    const { db, cp } = await both();
    expect(db).toEqual({ n: 2, members: 3 });
    expect(cp).toEqual(db);
  });

  it("F5 F2's library plus one more copy of a known song: n 2, members 4, as db.ts", async () => {
    await plant(WATERLOO_TWICE, [
      ["p1", 0, "a"],
      ["p1", 1, "b"],
      ["p2", 0, "c"],
      ["p3", 0, "b"],
    ]);
    const { db, cp } = await both();
    expect(db).toEqual({ n: 2, members: 4 });
    expect(cp).toEqual(db);
  });

  it("HURT two artists share a title: two songs, n 2, members 2, as db.ts", async () => {
    await plant(
      [
        ["h1", "Nine Inch Nails", "Hurt"],
        ["h2", "Johnny Cash", "Hurt"],
      ],
      [
        ["p1", 0, "h1"],
        ["p1", 1, "h2"],
      ],
    );
    const { db, cp } = await both();
    expect(db).toEqual({ n: 2, members: 2 });
    expect(cp).toEqual(db);
  });

  it("an empty library: n 0, members 0 through the coalesce, as db.ts", async () => {
    const { db, cp } = await both();
    expect(db).toEqual({ n: 0, members: 0 });
    expect(cp).toEqual(db);
  });
});
