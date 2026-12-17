// Lane 71373 (finding 71293-3, from lane 71293's mutant sample of db.ts). A rename re-judges the
// plays of the renamed identities only (src/lib/db.ts:1260-1261, "Served by idx_tracks_artist_name
// and idx_plays_track"). identityOrphanStmts matches a song on both fields, src/lib/db.ts:1240
// `.map(() => "(lower(x.artist) = lower(?) AND lower(x.name) = lower(?))")`; with OR for AND the
// pass re-rules every play of any song by the same artist or with the same name, and reads all of
// `tracks` per rename. Verdicts stay right either way, so no test caught it: the mutant passed the
// full suite. Here a play outside the renamed identities holds a planted wrong verdict, which only
// a pass that reaches it would rewrite.
// tests/orphan-scope.test.ts's rig: real store on the throwaway local file, plays and tracks seeded
// through the raw client, stored verdicts read straight from `plays`.
import { beforeEach, describe, expect, it } from "vitest";
import { play, rawClient, resetStore, track } from "./adversarial/helpers";
import { ownerStore } from "./owner-store";

const store = () => ownerStore();

/** Insert plays straight into the store with a given stored verdict (null = not ruled). */
async function seedPlays(rows: [trackId: string, contextUri: string | null, flag: number | null][]) {
  const c = await rawClient();
  await c.batch(
    rows.map(([tid, uri, flag], i) => ({
      sql: `INSERT INTO plays (track_id, played_at, context_type, context_uri, ctx_orphan)
            VALUES (?, ?, ?, ?, ?)`,
      args: [tid, `2026-10-01T00:${String(i).padStart(2, "0")}:00.000Z`, uri ? "playlist" : null, uri, flag],
    })),
    "write",
  );
}

/** Each play's stored verdict, by track id. */
async function stored(): Promise<Record<string, number | null>> {
  const c = await rawClient();
  const res = await c.execute("SELECT track_id, ctx_orphan FROM plays ORDER BY id");
  return Object.fromEntries(res.rows.map((r) => [String(r.track_id), r.ctx_orphan === null ? null : Number(r.ctx_orphan)]));
}

describe("71293-3: a rename re-judges the renamed identities' plays and no others", () => {
  beforeEach(resetStore);

  it("a play by the same artist, and one with the same name, keep a planted verdict", async () => {
    await store().storeSavedTracks([
      track("a", { title: "Song A", artist: "Art" }),
      track("b", { title: "Song B", artist: "Art" }),
      track("c", { title: "Song A", artist: "Other" }),
    ]);
    // No context: the rule says 0 for each. 1 is planted on all three, so a pass that reaches a
    // play rewrites it to 0.
    await seedPlays([
      ["a", null, 1],
      ["b", null, 1],
      ["c", null, 1],
    ]);

    await store().storeSavedTracks([track("a", { title: "Song A2", artist: "Art" })]);

    // a's play is in the renamed identity: re-judged. b (same artist) and c (same name) are not.
    expect(await stored()).toEqual({ a: 0, b: 1, c: 1 });
  });

  it("the same rename through recordPlays leaves a same-artist play's planted verdict too", async () => {
    await store().storeSavedTracks([
      track("a", { title: "Song A", artist: "Art" }),
      track("b", { title: "Song B", artist: "Art" }),
    ]);
    await seedPlays([
      ["a", null, 1],
      ["b", null, 1],
    ]);

    await store().recordPlays([play("a", "2026-10-02T00:00:00.000Z", 200_000, { name: "Song A2", artist: "Art" })]);

    const c = await rawClient();
    const res = await c.execute("SELECT track_id, ctx_orphan FROM plays WHERE played_at < '2026-10-02' ORDER BY id");
    expect(res.rows.map((r) => [String(r.track_id), Number(r.ctx_orphan)])).toEqual([
      ["a", 0],
      ["b", 1],
    ]);
  });
});
