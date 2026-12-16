// Lane 71008, finding 70974-1 (seeded property lane 70974, getLibraryTracks' name-based self-exclusion).
// getLibraryTracks tested exceptName for truthiness (src/lib/db.ts:3075 at 386228de,
// `ownCleaned: exceptName ? cleanedName(exceptName) : ""`), so a target named "" sent the sentinel "":
// its own output `Cleaned: ` counted as library, and an owned playlist named "" was dropped instead.
// The cases are lane 70974's shrunk ones (its tests/lane70974-shrunk.json, "empty", and seed 70974 case
// 268 for the ""-named playlist), inlined here; the describe is its lane70974-fixed.test.ts's 70974-1.
//
// Real: db.ts against the throwaway SQLite file from tests/setup.ts. No fetch is reached.
import { beforeEach, describe, expect, it } from "vitest";
import { cleanedName } from "@/lib/clean/names";
import { ownerStore } from "./owner-store";
import { resetStore, track } from "./adversarial/helpers";

const empty = [
  { seed: 70974, case: 49, t: "" },
  { seed: 1, case: 3, t: "" },
  { seed: 12648430, case: 0, t: "" },
];

const ME = "me";
async function library(rows: { id: string; name: string }[], exceptName?: string): Promise<string[]> {
  const store = ownerStore();
  await store.storePlaylists(rows.map((r) => ({ ...r, ownerId: ME, image: null, trackCount: 1 })), ME);
  for (const r of rows) await store.storePlaylistTracks(r.id, [track(`t_${r.id}`)]);
  return (await store.getLibraryTracks("target", exceptName)).map((x) => x.id).sort();
}

beforeEach(resetStore, 60_000);

describe("70974-1: an empty target name turns off the own-output exclusion, and the sentinel matches an empty-named playlist", () => {
  // names.ts:2 "A clean's library must NOT include the target's OWN output (`Cleaned: <target>`)"
  // db.ts:3072-3073 at 386228de "With no target name there's nothing to exclude → a sentinel no real
  // playlist matches."
  it.each(empty)("seed $seed case $case: target named \"\" — its own `Cleaned: ` output is not library", async ({ t }) => {
    const ids = await library([
      { id: "target", name: t },
      { id: "own", name: cleanedName(t) },
      { id: "plain", name: "Gym" },
    ], t);
    expect(ids).not.toContain("t_own");
    expect(ids).toContain("t_plain");
  });

  it("seed 70974 case 268: with no exceptName an owned playlist named \"\" is still library", async () => {
    const ids = await library([
      { id: "target", name: "Road" },
      { id: "emptyNamed", name: "" },
    ]);
    expect(ids).toContain("t_emptyNamed");
  });

  it("control: a non-empty target's own output is excluded", async () => {
    const ids = await library([
      { id: "target", name: "Road" },
      { id: "own", name: cleanedName("Road") },
    ], "Road");
    expect(ids).not.toContain("t_own");
  });
});
