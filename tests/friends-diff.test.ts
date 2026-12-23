// Known answers for the friends compare (docs/FRIENDS.md §4): diffTracks splits two song lists into
// only mine, only theirs and both, by the app's song identity (primary artist + title, any case),
// each side deduped, in each side's first-seen order; "both" keeps my copy.
import { describe, expect, it } from "vitest";
import { diffTracks } from "@/lib/spotify/domain";
import type { Track } from "@/lib/spotify/types";

const t = (id: string, artist: string, title: string): Track => ({ id, artist, title, uri: `spotify:track:${id}` });

describe("diffTracks", () => {
  it("splits by (artist, title), case-insensitively, deduped, keeping each side's order", () => {
    const mine = [t("m1", "Alpha", "One"), t("m2", "beta", "Two"), t("m3", "Alpha", "one"), t("m4", "Gamma", "Three")];
    const theirs = [t("x9", "BETA", "two"), t("x1", "Delta", "Four"), t("x2", "Delta", "Four"), t("x3", "Alpha", "One")];
    const d = diffTracks(mine, theirs);
    expect(d.onlyMine.map((x) => x.id)).toEqual(["m4"]);
    expect(d.onlyTheirs.map((x) => x.id)).toEqual(["x1"]);
    // My copies, in my order (m3 is m1's duplicate and is dropped).
    expect(d.shared.map((x) => x.id)).toEqual(["m1", "m2"]);
  });

  it("an empty side: everything is the other side's alone", () => {
    const mine = [t("m1", "A", "1"), t("m2", "A", "1")];
    expect(diffTracks(mine, [])).toEqual({ onlyMine: [mine[0]], onlyTheirs: [], shared: [] });
    expect(diffTracks([], mine)).toEqual({ onlyMine: [], onlyTheirs: [mine[0]], shared: [] });
  });

  it("the same id under a different name is a different song; a relinked id with the same name is the same", () => {
    const d = diffTracks([t("same", "A", "x"), t("a1", "B", "y")], [t("same", "A", "z"), t("b9", "B", "Y")]);
    expect(d.onlyMine.map((x) => x.title)).toEqual(["x"]);
    expect(d.onlyTheirs.map((x) => x.title)).toEqual(["z"]);
    expect(d.shared.map((x) => x.id)).toEqual(["a1"]);
  });

  it("the three parts cover each side's unique songs exactly once", () => {
    const mine = Array.from({ length: 40 }, (_, i) => t(`m${i}`, `art${i % 7}`, `song${i % 11}`));
    const theirs = Array.from({ length: 40 }, (_, i) => t(`x${i}`, `ART${(i + 3) % 7}`, `SONG${(i + 5) % 11}`));
    const d = diffTracks(mine, theirs);
    const key = (x: Track) => `${x.artist.toLowerCase()}|${x.title.toLowerCase()}`;
    const mineKeys = new Set(mine.map(key));
    const theirKeys = new Set(theirs.map(key));
    expect(d.onlyMine.length + d.shared.length).toBe(mineKeys.size);
    expect(d.onlyTheirs.length + d.shared.length).toBe(theirKeys.size);
    expect(d.shared.every((x) => theirKeys.has(key(x)))).toBe(true);
    expect(d.onlyMine.some((x) => theirKeys.has(key(x)))).toBe(false);
    expect(d.onlyTheirs.some((x) => mineKeys.has(key(x)))).toBe(false);
  });
});
