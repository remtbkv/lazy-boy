// Lane 70981, finding 70981-1: diffPlaylistList's imageChanges is slot-wise, so in the rewrite
// tier it lists rows whose image did not move. store-diff.ts:149-150 promises "Rows whose image
// moved, in incoming order. Meaningful for both `image-only` (it is the whole write) and
// `rewrite` (the reinsert carries them anyway)." At 822511aa the code (store-diff.ts:196-220)
// compared cached[i] with incoming[i], so a reorder or a replaced row read as an image move.
// No caller reads imageChanges outside the image-only tier (db.ts:2512, scripts/test-playlist-sync.mjs:131),
// so no write changes; red at 822511aa, green once imageChanges is keyed by id.
import { describe, it, expect } from "vitest";
import { diffPlaylistList, type PlaylistListRow } from "@/lib/store-diff";

const row = (id: string, image: string | null): PlaylistListRow => ({ id, name: id, ownerId: "me", image, trackCount: 1 });

describe("70981-1: diffPlaylistList imageChanges lists only rows whose image moved", () => {
  it("a reorder of two playlists, no image moved, lists no image change", () => {
    const cached = [row("p1", "a"), row("p2", "b")];
    const incoming = [row("p2", "b"), row("p1", "a")];
    const d = diffPlaylistList(incoming, cached);
    expect(d.tier).toBe("rewrite");
    expect(d.imageChanges).toEqual([]);
  });

  it("a replaced playlist (no cached version) is not an image move", () => {
    const d = diffPlaylistList([row("p2", "a")], [row("p1", null)]);
    expect(d.tier).toBe("rewrite");
    expect(d.imageChanges).toEqual([]);
  });

  it("a row whose image moved and whose slot moved is still listed", () => {
    const cached = [row("p1", "a"), row("p2", "b")];
    const incoming = [row("p2", "b"), row("p1", "z")];
    expect(diffPlaylistList(incoming, cached).imageChanges).toEqual([{ id: "p1", image: "z" }]);
  });

  it("the seeded shrunk cases (seeds 70981, 1215, 20261215) list no unmoved row", () => {
    // shrunk by the property run's loop (runs/props_main.txt, P17); names and images kept as generated
    const cases: [PlaylistListRow[], PlaylistListRow[], unknown][] = SHRUNK;
    for (const [incoming, cached, want] of cases) expect(diffPlaylistList(incoming, cached).imageChanges).toEqual(want);
  });
});

// from runs/props_main.txt (P17, one per seed: 70981, 1215, 20261215); cached trackCount "3" is
// the digit string the generator sometimes reads from SQLite (store-diff.ts:222 normalizes it)
const SHRUNK: [PlaylistListRow[], PlaylistListRow[], unknown][] = [
  [
    [{ id: "p2", name: "runs", ownerId: "friend", image: "https://mosaic.scdn.co/b", trackCount: 12 }],
    [{ id: "p1", name: "", ownerId: null, image: "https://mosaic.scdn.co/a", trackCount: 3 }],
    [],
  ],
  [
    [{ id: "p3", name: "", ownerId: "me", image: "i".repeat(85), trackCount: 3 }],
    [{ id: "p5", name: "", ownerId: undefined as unknown as null, image: "https://mosaic.scdn.co/a", trackCount: 12 }],
    [],
  ],
  [
    [{ id: "p2", name: "runs", ownerId: null, image: "https://mosaic.scdn.co/a", trackCount: 3 }],
    [{ id: "p3", name: "x".repeat(90), ownerId: "friend", image: "i".repeat(85), trackCount: "3" as unknown as number }],
    [],
  ],
];
