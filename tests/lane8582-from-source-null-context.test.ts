// Lane 8582, finding 70114-1: a song's "From" on the server's track rows (SELECT_TRACK, db.ts)
// is the context of its MOST RECENT play (TrackStats `source`), with backfill rows and skips
// ranked last. The ranking compared `p2.context_type = 'backfill'` and `p2.skipped = 1`, which
// are NULL for a play with no context (Spotify reports none for a song started outside a
// playlist or album; scripts/import-extended-history.mjs writes every imported play with
// context_type NULL) or with a pending skip verdict, and SQLite sorts NULL first in ascending
// order: that play outranked every later play, so the all-time list and the server's day rows
// showed "—" where the latest play came from a named playlist.
//
// Real store (tests/setup.ts), no Spotify.
import { beforeEach, describe, expect, it } from "vitest";
import { ownerStore } from "./owner-store";
import { play, rawClient, resetStore } from "./adversarial/helpers";

const store = ownerStore();
const ROAD = "spotify:playlist:ROAD";
const OLD = "2026-11-09T10:00:00.000Z";
const NEW = "2026-12-08T10:00:00.000Z";

async function seed(firstContext: "none" | "album") {
  await store.recordContexts([
    { uri: ROAD, name: "Road", type: "playlist" },
    { uri: "spotify:album:AL", name: "The Album", type: "album" },
  ]);
  // A month ago X played with no context (or from an album), then a filler song; yesterday X
  // played from the playlist Road.
  const first = firstContext === "none" ? {} : { contextType: "album", contextUri: "spotify:album:AL" };
  await store.recordPlays([play("X", OLD, 200_000, first)]);
  await store.recordPlays([play("F", "2026-11-09T11:00:00.000Z", 200_000)]);
  await store.recordPlays([play("X", NEW, 200_000, { contextType: "playlist", contextUri: ROAD })]);
}

describe("70114-1: the From of a song is its most recent play's, whatever older plays carried", () => {
  // 70475-21: the file's first store open, 0.8-1.3 s alone at load 77-80 (lane 70571; census 13.3 s at load 46), past the 10 s hook default in full runs.
  beforeEach(resetStore, 60_000);

  it("an older context-less play does not outrank yesterday's play from Road", async () => {
    await seed("none");
    const allX = (await store.getAllTimePlays(300)).find((r) => r.id === "X");
    const dayX = (await store.getPlaysByDay("2026-12-08", 0)).find((r) => r.id === "X");
    expect(allX?.lastPlayed).toBe(NEW);
    expect(allX?.source).toBe("Road");
    expect(dayX?.source).toBe("Road");
  });

  it("an older play with a pending (NULL) skip verdict does not outrank yesterday's play", async () => {
    await seed("album");
    const c = await rawClient();
    await c.execute({ sql: "UPDATE plays SET skipped = NULL WHERE track_id = 'X' AND played_at = ?", args: [OLD] });
    await c.execute({ sql: "UPDATE plays SET skipped = 0 WHERE track_id = 'X' AND played_at = ?", args: [NEW] });
    const allX = (await store.getAllTimePlays(300)).find((r) => r.id === "X");
    expect(allX?.source).toBe("Road");
  });

  it("control: when the older play had a context too, the newest play's wins", async () => {
    await seed("album");
    const allX = (await store.getAllTimePlays(300)).find((r) => r.id === "X");
    expect(allX?.source).toBe("Road");
  });
});
