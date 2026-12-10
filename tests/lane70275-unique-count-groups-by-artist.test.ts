// Lane 70275, finding 70190-3 (test gap, from audit lane 70190's
// tests/lane70190-unique-count-groups-by-artist.test.ts). recomputeUniqueSongCount groups the
// library's memberships by `lower(artist), lower(name)` (`GROUP BY a, m`, 7842e30); mutant d1,
// `GROUP BY m` (title only), passed every test that reads the count, because no fixture held two
// songs sharing a title under different artists. The count is the song total /playlists shows.
// Case 1 goes red on d1 (`expected 1 to be 2`); case 2 is the control, the same answer under
// either key, and holds that one song under two ids (letter case) counts once.
import { beforeEach, describe, expect, it } from "vitest";
import { rawClient, resetStore } from "./adversarial/helpers";
import { ownerStore } from "./owner-store";

const owner = ownerStore();

async function library(songs: [id: string, name: string, artist: string][]): Promise<void> {
  const c = await rawClient();
  await c.batch(
    [
      {
        sql: "INSERT INTO playlists (id, name, owner_id, image, track_count, position) VALUES (?,?,?,?,?,?)",
        args: ["P0", "Mine", "me", null, songs.length, 0],
      },
      ...songs.flatMap(([id, name, artist], i) => [
        {
          sql: "INSERT INTO tracks (id, name, artist, uri, duration_ms) VALUES (?,?,?,?,?)",
          args: [id, name, artist, `spotify:track:${id}`, 200_000],
        },
        { sql: "INSERT INTO playlist_tracks (playlist_id, position, track_id) VALUES (?,?,?)", args: ["P0", i, id] },
      ]),
    ],
    "write",
  );
}

describe("70190-3: the unique song count keys on artist and title", () => {
  beforeEach(async () => {
    await resetStore();
  });

  it("two songs that share a title under different artists count twice", async () => {
    await library([
      ["h1", "Home", "Artist One"],
      ["h2", "Home", "Artist Two"],
    ]);
    expect(await owner.recomputeUniqueSongCount()).toBe(2);
  });

  it("control: one song under two ids, by letter case, counts once beside a second title", async () => {
    await library([
      ["h1", "Home", "Artist One"],
      ["h3", "home", "artist one"],
      ["a1", "Away", "Artist One"],
    ]);
    expect(await owner.recomputeUniqueSongCount()).toBe(2);
  });
});
