// Lane 70881, finding 70881-1: diffKeyed upserts every copy of a repeated incoming id.
// store-diff.ts:4-5 promises "the minimal set of rows that actually changed, so a steady-state
// sync writes ~nothing". The caller (db.ts storeSavedTracks) passes Spotify's /me/tracks pages
// unfiltered (resources.ts savedTracks), and an offset-paged answer can repeat an entry (the race
// store-diff.ts:166-167 names for /me/playlists; storePlaylists dedupes its input for it,
// finding 70116-1). saved_tracks is PK track_id, so two upserts land one row: one is a wasted
// billed write, and the next sync of the same list writes the row again.
// Red at 0a848e16; green once diffKeyed (or storeSavedTracks) keeps one copy per id.
import { describe, it, expect } from "vitest";
import { diffKeyed, type KeyedRow } from "@/lib/store-diff";

// apply as db.ts storeSavedTracks does: ON CONFLICT(track_id) DO UPDATE, then DELETE ids
function apply(cached: KeyedRow[], d: { upserts: KeyedRow[]; deletes: string[] }): KeyedRow[] {
  const s = new Map(cached.map((r) => [r.trackId, { ...r }]));
  for (const r of d.upserts) s.set(r.trackId, { ...r });
  for (const id of d.deletes) s.delete(id);
  return [...s.values()];
}

describe("70881-1: diffKeyed with a repeated incoming id", () => {
  // shrunk by hand from the property run (seed 70881, case 0: t16@1, t16@2 against an empty cache)
  const incoming: KeyedRow[] = [
    { trackId: "a", addedAt: null, position: 0 },
    { trackId: "a", addedAt: null, position: 1 },
  ];

  it("upserts the one row once", () => {
    const d = diffKeyed(incoming, []);
    expect(d.upserts).toEqual([{ trackId: "a", addedAt: null, position: 0 }]);
  });

  it("the next sync of the same list writes nothing", () => {
    const after = apply([], diffKeyed(incoming, []));
    expect(diffKeyed(incoming, after)).toEqual({ upserts: [], deletes: [] });
  });

  it("the seeded shrunk cases (seeds 70881, 1213, 20261214) upsert each id once", () => {
    const cases: KeyedRow[][] = [
      [{ trackId: "t16", addedAt: null, position: 1 }, { trackId: "t16", addedAt: null, position: 2 }],
      [{ trackId: "愛11", addedAt: "906MSv", position: 0 }, { trackId: "愛11", addedAt: null, position: 2 }],
      [{ trackId: "t17", addedAt: null, position: 1 }, { trackId: "t17", addedAt: null, position: 3 }],
    ];
    for (const inc of cases) {
      const d = diffKeyed(inc, []);
      expect(new Set(d.upserts.map((r) => r.trackId)).size).toBe(d.upserts.length);
      expect(d.upserts).toEqual([inc[0]]);
    }
  });
});
