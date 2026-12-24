// Lane 70949, finding 70832-2 (from lane 70832's audit of the scripts' SQL copies). scripts/bench-reads.mjs
// says its SQL is "copied verbatim from src/lib/db.ts where named", and measurement 6 (`uniqueSongScan`)
// times the unique-song statement. 7842e30c turned db.ts recomputeUniqueSongCount's statement into a
// GROUP BY that also returns `members`; the bench kept timing the DISTINCT statement with `n` only. The
// statement measurement 6 runs is found through its `q(...)` call and sliced out of the script at run
// time (the script needs the live store and data/replica.db, so it is never run), then run beside db.ts's
// own recomputeUniqueSongCount on planted throwaway stores.
//
// F2 and F5 are lane 70832's pair: the same `n` (2) and different `members` (3 and 4). HURT is two
// artists sharing a title, which only grouping by artist as well as title counts as two songs.
import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { rawClient, resetStore } from "./adversarial/helpers";
import { ownerStore } from "./owner-store";

const owner = ownerStore();
const repo = path.resolve(__dirname, "..");
const read = (p: string) => fs.readFileSync(path.join(repo, p), "utf8");

/** The statement measurement 6 times: the const named in `uniqueSongScan`'s q(...) call. */
function copySql(): string {
  const src = read("scripts/bench-reads.mjs");
  const use = src.match(/uniqueSongScan:\s*\[SELECT1,\s*\{\s*key:\s*"distinctScan",\s*run:\s*q\((\w+)\)/);
  if (!use) throw new Error("bench-reads.mjs: measurement 6 (uniqueSongScan) not found");
  const m = src.match(new RegExp(`const ${use[1]} = \`([\\s\\S]*?)\`;`));
  if (!m) throw new Error(`bench-reads.mjs: const ${use[1]} not found`);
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
  console.log(`[70949] db.ts n=${db.n} members=${db.members} | bench-reads n=${cp.n} members=${cp.members}`);
  return { db: { n: db.n, members: db.members }, cp };
}

const WATERLOO_TWICE: Song[] = [
  ["a", "ABBA", "Waterloo"],
  ["b", "abba", "WATERLOO"],
  ["c", "ABBA", "SOS"],
];

describe("70832-2: bench-reads' measurement 6 times db.ts recomputeUniqueSongCount's statement", () => {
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
