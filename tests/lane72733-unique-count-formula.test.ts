// Lane 72733, review item 4 of fix/72720-history (call 25 C): the cached "K unique songs" count was served under the
// old formula until library_seq moved, and the first write of the user's Spotify id (meta me_id) moved nothing, so a
// count taken before the id was known (every cached playlist) stood. The stored value now names its formula (`f`);
// a value without it, or one stored before me_id changed, is recounted in the background on the next read. Red at
// 8234695c. Real store (tests/setup.ts's throwaway SQLite file), real db.ts; also the day reads' cache keys (6c).
import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { rawClient, resetStore, sleep } from "./adversarial/helpers";
import { ownerStore } from "./owner-store";

const store = ownerStore();

async function storedCount(): Promise<string | null> {
  const c = await rawClient();
  const r = await c.execute("SELECT value FROM meta WHERE key = 'unique_song_count'");
  return r.rows[0] ? String(r.rows[0].value) : null;
}
async function storeCount(value: object): Promise<void> {
  const c = await rawClient();
  await c.execute({
    sql: "INSERT INTO meta (key, value) VALUES ('unique_song_count', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    args: [JSON.stringify(value)],
  });
}
const pl = (id: string, ownerId: string) => ({ id, name: id, ownerId, image: null, trackCount: 1 });

describe("72733 item 4: the unique-song count's cache names its formula", () => {
  beforeEach(resetStore, 60_000);

  it("a count stored by the old formula is recounted on the next read, though library_seq has not moved", async () => {
    const c = await rawClient();
    await c.execute("INSERT INTO tracks (id, name, artist, uri) VALUES ('s1', 'Liked', 'A', 'spotify:track:s1')");
    await c.execute("INSERT INTO saved_tracks (track_id, added_at, position) VALUES ('s1', NULL, 0)");
    // seq null matches the unset library_seq (resetStore deletes it), as lane 71323's control.
    await storeCount({ n: 99, seq: null, members: 0 });
    expect(await store.getUniqueSongCount()).toBe(99);
    let row = await storedCount();
    for (let i = 0; i < 200 && JSON.parse(row!).n === 99; i++) {
      await sleep(25);
      row = await storedCount();
    }
    expect(JSON.parse(row!).n).toBe(1);
    expect(await store.getUniqueSongCount()).toBe(1);
  });

  it("the first write of me_id marks the stored count for a recount (the list unchanged)", async () => {
    await store.storePlaylists([pl("p1", "me")], null);
    await store.recomputeUniqueSongCount();
    expect(JSON.parse((await storedCount())!).f).toBeDefined();
    await store.storePlaylists([pl("p1", "me")], "me");
    expect(JSON.parse((await storedCount())!).f).toBeUndefined();
  });

  it("a changed me_id marks it too (the list changed); the same id does not", async () => {
    await store.storePlaylists([pl("p1", "me")], "me");
    await store.recomputeUniqueSongCount();
    await store.storePlaylists([pl("p1", "me"), pl("p2", "me")], "me");
    expect(JSON.parse((await storedCount())!).f).toBeDefined();
    await store.storePlaylists([pl("p1", "me"), pl("p3", "me")], "you");
    expect(JSON.parse((await storedCount())!).f).toBeUndefined();
  });

  it("the docstring says what it counts, not that it is the search's library", () => {
    const db = fs.readFileSync(path.resolve(__dirname, "..", "src/lib/db.ts"), "utf8");
    expect(db).not.toMatch(/the set Home's search\s*\n?\s*\*?\s*calls the library/);
  });
});

describe("72733 item 6c: the day reads' cache keys name the start rule", () => {
  it("daily-stats and both plays-by-day caches carry DAY_RULE in their key parts", () => {
    const db = fs.readFileSync(path.resolve(__dirname, "..", "src/lib/db.ts"), "utf8");
    for (const name of ["daily-stats", "plays-by-day-frozen", "plays-by-day-live"]) {
      expect(db, name).toMatch(new RegExp(`userCache\\(\\s*"${name}",[\\s\\S]{0,200}?\\[DAY_RULE\\]`));
    }
  });
});
