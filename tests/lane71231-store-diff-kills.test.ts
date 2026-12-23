// Lane 71231, findings 71231-1 and 71231-2: two promises in src/lib/store-diff.ts that no test reads.
// 71231-1: diffKeyed's comment says "rows whose added_at/position changed or that are new → upserts",
// but every addedAt case in the suite also moves the position, so dropping the added_at arm passes.
// 71231-2: PlaylistListDiff.imageChanges is "Rows whose image moved, in incoming order", but every
// case lists at most one row, so reversing the order passes.
// Landed by lane 71263 to close findings 71231-1 and 71231-2.
import { describe, expect, it } from "vitest";
import { diffKeyed, diffPlaylistList, type PlaylistListRow } from "@/lib/store-diff";

describe("71231-1: diffKeyed upserts a row whose added_at alone changed", () => {
  it("a song unliked and liked again at the top keeps its slot and gets the new added_at", () => {
    const cached = [
      { trackId: "a", addedAt: "2026-12-01T00:00:00Z", position: 0 },
      { trackId: "b", addedAt: "2026-11-01T00:00:00Z", position: 1 },
    ];
    const incoming = [
      { trackId: "a", addedAt: "2026-12-17T00:00:00Z", position: 0 },
      { trackId: "b", addedAt: "2026-11-01T00:00:00Z", position: 1 },
    ];
    expect(diffKeyed(incoming, cached)).toEqual({
      upserts: [{ trackId: "a", addedAt: "2026-12-17T00:00:00Z", position: 0 }],
      deletes: [],
    });
  });

  it("an added_at that goes from a value to null is upserted too", () => {
    const d = diffKeyed([{ trackId: "a", addedAt: null, position: 0 }], [{ trackId: "a", addedAt: "t1", position: 0 }]);
    expect(d.upserts).toEqual([{ trackId: "a", addedAt: null, position: 0 }]);
  });
});

describe("71231-2: imageChanges lists the moved rows in incoming order", () => {
  const row = (id: string, image: string): PlaylistListRow => ({ id, name: id, ownerId: "me", image, trackCount: 1 });
  it("three rotated covers come back in the incoming list's order", () => {
    const cached = [row("p1", "a1"), row("p2", "a2"), row("p3", "a3")];
    const incoming = [row("p1", "b1"), row("p2", "a2"), row("p3", "b3")];
    const d = diffPlaylistList(incoming, cached);
    expect(d.tier).toBe("image-only");
    expect(d.imageChanges).toEqual([
      { id: "p1", image: "b1" },
      { id: "p3", image: "b3" },
    ]);
  });
});
